const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
require('dotenv').config();
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const cors = require('cors');
const { OAuth2Client } = require('google-auth-library');
const QRCode = require('qrcode');

const app = express();
const PORT = process.env.PORT || 5000;
const HOST = '0.0.0.0';
app.set('trust proxy', 1);
const mongoURI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/scancheck?retryWrites=false';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '556271478426-kbs3q9v1cb5p9n9ku1ms9rl2gf962jd7.apps.googleusercontent.com';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || '';

// Helper to get the dynamic base URL from the request
function getDynamicBaseUrl(req) {
    const host = req.get('host'); // e.g. "192.168.100.3:5000" or "localhost:5000"
    const proto = req.headers['x-forwarded-proto'] || req.protocol;
    return `${proto}://${host}`;
}
const oauth2Client = new OAuth2Client(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI);
const adminSessions = new Map();
const adminLoginCodes = new Map();
const teacherSessions = new Map();
const teacherLoginCodes = new Map();
const ADMIN_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const ADMIN_LOGIN_CODE_TTL_MS = 60 * 1000;
const hasGoogleOAuthConfig = Boolean(
    GOOGLE_CLIENT_ID &&
    GOOGLE_CLIENT_SECRET &&
    GOOGLE_CLIENT_ID !== 'YOUR_GOOGLE_CLIENT_ID' &&
    GOOGLE_CLIENT_SECRET !== 'YOUR_GOOGLE_CLIENT_SECRET' &&
    GOOGLE_CLIENT_SECRET !== 'PASTE_YOUR_CLIENT_SECRET_HERE'
);

if (!hasGoogleOAuthConfig) {
    console.warn('Google OAuth is not fully configured yet. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET before testing the login flow.');
}

function isValidGmailEmail(email) {
    return typeof email === 'string' && /^[a-zA-Z0-9._%+-]+@gmail\.com$/i.test(email.trim());
}

// ==========================================
// 1. MIDDLEWARES
// ==========================================
app.use(cors({
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
}));
app.use(express.json());
app.use((req, res, next) => {
    if (/\.html?$/i.test(req.path) || req.path === '/') {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
    }
    next();
});
app.use(express.static(path.join(__dirname)));

app.get('/health', (req, res) => {
    res.status(200).json({
        status: 'ok',
        database: isMongoConnected ? 'connected' : 'unavailable'
    });
});

// ==========================================
// 2. DATABASE CONNECTION (MongoDB)
// ==========================================
let isMongoConnected = false;

mongoose.connection.on('connected', () => {
    isMongoConnected = true;
});

mongoose.connection.on('disconnected', () => {
    isMongoConnected = false;
});

async function connectToMongo() {
    try {
        await mongoose.connect(mongoURI, {
            family: 4,
            serverSelectionTimeoutMS: 5000
        });

        isMongoConnected = true;
        console.log(`✅ Connected to MongoDB database "${mongoose.connection.name}".`);
        await migrateStudentIndexes();
    } catch (err) {
        isMongoConnected = false;
        console.error('MongoDB connection error:', err.message);
        console.log('Check that MongoDB Server is running. Retrying in 5 seconds...');
        setTimeout(connectToMongo, 5000);
        return;
    }

    try {
        await seedAdminAccount();
    } catch (err) {
        console.error('Unable to create the administrator account:', err.message);
    }
}

connectToMongo();

// ==========================================
// 3. USER SCHEMA AT MODEL PARA SA MONGODB
// ==========================================
const userSchema = new mongoose.Schema({
    username: { type: String, required: true, unique: true },
    email: { type: String, required: true },
    role: { type: String, required: true, enum: ['teacher', 'admin'], default: 'teacher' },
    password: { type: String, required: true },
    profilePic: { type: String, required: false },
    isActive: { type: Boolean, default: true }
}, { timestamps: true });

const User = mongoose.model('User', userSchema);

async function seedAdminAccount() {
    const username = (process.env.ADMIN_USERNAME || '').trim();
    const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
    const password = process.env.ADMIN_PASSWORD || '';
    const hasAdminConfig = username || email || password;

    if (!hasAdminConfig) {
        console.log('Admin account not configured. Set ADMIN_USERNAME, ADMIN_EMAIL, and ADMIN_PASSWORD in .env to create one.');
        return;
    }

    if (!username || !isValidGmailEmail(email) || password.length < 12) {
        console.error('Admin account was not created. Set ADMIN_USERNAME, a valid ADMIN_EMAIL, and an ADMIN_PASSWORD of at least 12 characters in .env.');
        return;
    }

    const existingUser = await User.findOne({
        $or: [
            { username: { $regex: new RegExp(`^${username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
            { email: { $regex: new RegExp(`^${email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } }
        ]
    });

    if (existingUser) {
        if (existingUser.role === 'admin') {
            console.log(`Admin account "${existingUser.username}" already exists in MongoDB.`);
        } else {
            console.error('Admin account was not created because the configured username or email already belongs to a non-admin account.');
        }
        return;
    }

    const hashedPassword = await bcrypt.hash(password, 12);
    await User.create({ username, email, role: 'admin', password: hashedPassword });
    console.log(`Admin account "${username}" was created in MongoDB.`);
}

// A quiz is the shared source of truth for both the website and Android OMR app.
// answerKey is an array of question entries. Each entry is an object:
//   { t: 'MC'|'TF'|'YN', a: <answer index> }
// where for 'MC' a is 0-4 (A-E), and for 'TF'/'YN' a is 0/1 (False/True, No/Yes).
// Legacy quizzes stored as plain numbers (A=0..E=4) are still accepted and
// normalized to { t: 'MC', a }.
const quizSchema = new mongoose.Schema({
    ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    answerKey: { type: [mongoose.Schema.Types.Mixed], required: true },
    totalItems: { type: Number, required: true, min: 1, max: 60 },
    isArchived: { type: Boolean, default: false }
}, { timestamps: true });
quizSchema.index({ ownerId: 1, createdAt: -1 });
const Quiz = mongoose.model('Quiz', quizSchema);

// Normalize an answerKey array. Accepts either the legacy plain-number format
// (MC only) or the object format. Returns a normalized object array or null
// if the input is invalid.
function normalizeAnswerKey(arr) {
    if (!Array.isArray(arr) || arr.length === 0) return null;
    const out = [];
    for (const item of arr) {
        if (Number.isInteger(item)) {
            // Legacy MC-only format: A=0, B=1, C=2, D=3, E=4
            if (item < 0 || item > 4) return null;
            out.push({ t: 'MC', a: item });
        } else if (item && typeof item === 'object') {
            const t = String(item.t || 'MC').toUpperCase();
            const a = Number(item.a);
            if (t === 'MC') {
                if (!Number.isInteger(a) || a < 0 || a > 4) return null;
            } else if (t === 'TF') {
                if (a !== 0 && a !== 1) return null;
            } else if (t === 'YN') {
                if (a !== 0 && a !== 1) return null;
            } else {
                return null;
            }
            out.push({ t, a });
        } else {
            return null;
        }
    }
    return out;
}

// Each scanned result is stored as its own document. There is intentionally no
// TTL/expiry index here: score records are retained until an authorized user
// explicitly deletes them.
const scoreSchema = new mongoose.Schema({
    ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    teacherAccount: { type: String, trim: true, maxlength: 254, default: '' },
    studentName: { type: String, required: true, trim: true, maxlength: 160 },
    studentNumber: { type: String, trim: true, maxlength: 50, default: '' },
    score: { type: Number, required: true, min: 0 },
    totalItems: { type: Number, required: true, min: 1 },
    quizId: { type: String, required: true, trim: true, maxlength: 100 },
    section: { type: String, trim: true, maxlength: 100, default: '' },
    academicYear: { type: String, trim: true, maxlength: 30, default: '' },
    recordFileId: { type: String, trim: true, maxlength: 100, default: '' },
    answers: { type: [Number], default: [] }
}, { timestamps: true });

// These indexes keep date- and quiz-based history queries efficient as the
// collection grows over many years. They do not limit the number of records.
scoreSchema.index({ createdAt: -1 });
scoreSchema.index({ quizId: 1, createdAt: -1 });
scoreSchema.index({ teacherAccount: 1, quizId: 1, createdAt: -1 });
scoreSchema.index({ section: 1, academicYear: 1, createdAt: -1 });
scoreSchema.index({ ownerId: 1, quizId: 1, createdAt: -1 });
const Score = mongoose.model('Score', scoreSchema);

// A record file is a teacher-created container for the students and scores of
// one section and school year.
const recordFileSchema = new mongoose.Schema({
    ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    section: { type: String, required: true, trim: true, maxlength: 100 },
    academicYear: { type: String, required: true, trim: true, maxlength: 30 }
}, { timestamps: true });
recordFileSchema.index({ section: 1, academicYear: 1, createdAt: -1 });
recordFileSchema.index({ ownerId: 1, createdAt: -1 });
const RecordFile = mongoose.model('RecordFile', recordFileSchema);

const studentSchema = new mongoose.Schema({
    ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    studentId: { type: String, required: true, trim: true, uppercase: true, maxlength: 40 },
    name: { type: String, required: true, trim: true, maxlength: 160 },
    section: { type: String, trim: true, maxlength: 100, default: '' },
    academicYear: { type: String, trim: true, maxlength: 30, default: '' },
    gender: { type: String, trim: true, maxlength: 20, default: '' }
}, { timestamps: true });
studentSchema.index({ ownerId: 1, studentId: 1 }, { unique: true });
studentSchema.index({ ownerId: 1, name: 1, section: 1, academicYear: 1 }, { unique: true });
const Student = mongoose.model('Student', studentSchema);

async function migrateStudentIndexes() {
    await Student.init();
    await Student.collection.createIndex(
        { ownerId: 1, studentId: 1 },
        { unique: true, name: 'ownerId_1_studentId_1' }
    );
    await Student.collection.createIndex(
        { ownerId: 1, name: 1, section: 1, academicYear: 1 },
        { unique: true, name: 'ownerId_1_name_1_section_1_academicYear_1' }
    );
    const indexes = await Student.collection.indexes();
    const legacyIndexes = indexes
        .filter((index) => index.name === 'studentId_1' || index.name === 'name_1_section_1_academicYear_1')
        .map((index) => index.name);

    for (const indexName of legacyIndexes) {
        await Student.collection.dropIndex(indexName);
        console.log(`Removed legacy global student index "${indexName}".`);
    }
}

function cleanStudentId(value) {
    return String(value || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
}

function generatedStudentId() {
    return `STU-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

function requireMongo(req, res, next) {
    if (!isMongoConnected) {
        return res.status(503).json({
            message: 'Database is unavailable. Please make sure MongoDB is running or MONGODB_URI is set correctly.'
        });
    }

    next();
}

function createAdminSession(user) {
    const now = Date.now();
    for (const [sessionToken, session] of adminSessions) {
        if (session.expiresAt <= now) adminSessions.delete(sessionToken);
    }
    const token = crypto.randomBytes(32).toString('hex');
    adminSessions.set(token, {
        userId: String(user._id),
        expiresAt: now + ADMIN_SESSION_TTL_MS
    });
    return token;
}

function createTeacherSession(user) {
    const now = Date.now();
    for (const [sessionToken, session] of teacherSessions) {
        if (session.expiresAt <= now) teacherSessions.delete(sessionToken);
    }
    const token = crypto.randomBytes(32).toString('hex');
    teacherSessions.set(token, {
        userId: String(user._id),
        expiresAt: now + ADMIN_SESSION_TTL_MS
    });
    return token;
}

function revokeUserSessions(userId) {
    const targetUserId = String(userId);
    for (const [token, session] of teacherSessions) {
        if (session.userId === targetUserId) teacherSessions.delete(token);
    }
    for (const [token, session] of adminSessions) {
        if (session.userId === targetUserId) adminSessions.delete(token);
    }
    for (const [code, login] of teacherLoginCodes) {
        if (login.userId === targetUserId) teacherLoginCodes.delete(code);
    }
    for (const [code, login] of adminLoginCodes) {
        if (login.userId === targetUserId) adminLoginCodes.delete(code);
    }
}

function createAdminLoginCode(user) {
    const now = Date.now();
    for (const [loginCode, login] of adminLoginCodes) {
        if (login.expiresAt <= now) adminLoginCodes.delete(loginCode);
    }
    const code = crypto.randomBytes(32).toString('hex');
    adminLoginCodes.set(code, {
        userId: String(user._id),
        expiresAt: now + ADMIN_LOGIN_CODE_TTL_MS
    });
    return code;
}

function serializeUser(user) {
    return {
        id: String(user._id),
        username: user.username,
        email: user.email,
        role: user.role,
        isActive: user.isActive !== false,
        status: user.isActive === false ? 'Disabled' : 'Active',
        registeredAt: user.createdAt || (
            user._id && typeof user._id.getTimestamp === 'function'
                ? user._id.getTimestamp()
                : null
        )
    };
}

function createTeacherLoginCode(user) {
    const now = Date.now();
    for (const [loginCode, login] of teacherLoginCodes) {
        if (login.expiresAt <= now) teacherLoginCodes.delete(loginCode);
    }
    const code = crypto.randomBytes(32).toString('hex');
    teacherLoginCodes.set(code, {
        userId: String(user._id),
        expiresAt: now + ADMIN_LOGIN_CODE_TTL_MS
    });
    return code;
}

function accountOwnerFilter(req) {
    return req.accountUser.role === 'admin' ? {} : { ownerId: req.accountUser._id };
}

async function requireAccount(req, res, next) {
    const authorization = req.get('authorization') || '';
    const match = authorization.match(/^Bearer ([a-f0-9]{64})$/i);
    if (!match) {
        return res.status(401).json({ message: 'Please sign in to access account data.' });
    }

    const token = match[1];
    let session = adminSessions.get(token);
    if (session && session.expiresAt <= Date.now()) {
        adminSessions.delete(token);
        session = null;
    }
    if (!session) {
        session = teacherSessions.get(token);
        if (session && session.expiresAt <= Date.now()) {
            teacherSessions.delete(token);
            session = null;
        }
    }
    if (!session) {
        return res.status(401).json({ message: 'Your sign-in has expired. Please sign in again.' });
    }

    try {
        const user = await User.findById(session.userId);
        if (!user || user.isActive === false || (user.role !== 'admin' && user.role !== 'teacher')) {
            adminSessions.delete(token);
            teacherSessions.delete(token);
            return res.status(403).json({ message: 'This account is unavailable.' });
        }
        req.accountUser = user;
        req.accountSessionToken = token;
        req.accountIsAdmin = user.role === 'admin';
        next();
    } catch (err) {
        console.error('Account authentication error:', err);
        res.status(500).json({ message: 'Unable to verify your account.' });
    }
}

async function requireAdmin(req, res, next) {
    const authorization = req.get('authorization') || '';
    const match = authorization.match(/^Bearer ([a-f0-9]{64})$/i);
    if (!match) {
        return res.status(401).json({ message: 'Admin authentication is required.' });
    }

    const token = match[1];
    const session = adminSessions.get(token);
    if (!session || session.expiresAt <= Date.now()) {
        adminSessions.delete(token);
        return res.status(401).json({ message: 'Admin session is invalid or expired. Sign in again.' });
    }

    try {
        const user = await User.findById(session.userId);
        if (!user || user.role !== 'admin' || user.isActive === false) {
            adminSessions.delete(token);
            return res.status(403).json({ message: 'Administrator access is required.' });
        }
        req.adminUser = user;
        req.adminSessionToken = token;
        next();
    } catch (err) {
        console.error('Admin authentication error:', err);
        res.status(500).json({ message: 'Unable to verify administrator access.' });
    }
}

app.post('/api/students', requireMongo, requireAccount, async (req, res) => {
    try {
        const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
        const section = typeof req.body.section === 'string' ? req.body.section.trim() : '';
        const academicYear = typeof req.body.academicYear === 'string' ? req.body.academicYear.trim() : '';
        const gender = typeof req.body.gender === 'string' ? req.body.gender.trim() : '';
        if (!name) return res.status(400).json({ message: 'Student name is required.' });
        const requestedId = cleanStudentId(req.body.studentId);
        const ownerId = req.accountUser._id;
        const studentIdentity = { ownerId, name, section, academicYear };
        const existing = await Student.findOne(studentIdentity);
        const studentId = existing?.studentId || requestedId || generatedStudentId();
        const conflict = await Student.findOne({ ownerId, studentId });
        if (conflict && String(conflict._id) !== String(existing?._id)) {
            return res.status(409).json({ message: 'Student ID is already assigned to another student.' });
        }
        const student = await Student.findOneAndUpdate(
            studentIdentity,
            { $set: { ownerId, studentId, name, section, academicYear, gender } },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );
        res.status(existing ? 200 : 201).json(student);
    } catch (err) {
        console.error('Student save error:', err);
        res.status(500).json({ message: 'Unable to save student.' });
    }
});

app.get('/api/students/lookup/:studentId', requireMongo, requireAccount, async (req, res) => {
    const studentId = cleanStudentId(req.params.studentId);
    if (!studentId) return res.status(400).json({ message: 'Student ID is required.' });
    const student = await Student.findOne({ ...accountOwnerFilter(req), studentId }).select('studentId name section academicYear gender');
    if (!student) return res.status(404).json({ message: 'Student ID not found.' });
    res.json(student);
});

app.get('/api/students', requireMongo, requireAccount, async (req, res) => {
    res.json(await Student.find(accountOwnerFilter(req)).select('studentId name section academicYear gender').sort({ name: 1 }).lean());
});

// ==========================================
// 4. FRONT-END ROUTES
// ==========================================
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'log.html'));
});

app.get('/register', (req, res) => {
    res.sendFile(path.join(__dirname, 'register.html'));
});

app.get('/dashboard', (req, res) => {
    res.sendFile(path.join(__dirname, 'dashboard.html'));
});

app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'admin.html'));
});

app.get('/admin.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'admin.html'));
});

app.get('/profile', (req, res) => {
    res.sendFile(path.join(__dirname, 'profile.html'));
});

app.get('/forgot', (req, res) => {
    res.sendFile(path.join(__dirname, 'forgorp.html'));
});

app.get('/omr-sheet', (req, res) => {
    res.sendFile(path.join(__dirname, 'testsync-omr-sheet.html'));
});

// Serve the APK download page and APK file for phone installation
app.get('/install', (req, res) => {
    res.sendFile(path.join(__dirname, 'install-apk.html'));
});

app.get('/apk', (req, res) => {
    const apkPath = path.join(__dirname, 'android-scanner', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
    if (fs.existsSync(apkPath)) {
        res.download(apkPath, 'TestSync-v1.0.apk');
    } else {
        res.status(404).send('APK file not found. Run ./gradlew assembleDebug first.');
    }
});

app.get('/auth/google', (req, res) => {
    if (!hasGoogleOAuthConfig) {
        return res.status(500).send('Google OAuth is not configured yet. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in your environment, then restart the server.');
    }

    const redirectUri = GOOGLE_REDIRECT_URI || `${getDynamicBaseUrl(req).replace(/\/+$/, '')}/auth/google/callback`;
    const oauthClient = new OAuth2Client(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, redirectUri);

    const authUrl = oauthClient.generateAuthUrl({
        access_type: 'offline',
        prompt: 'select_account',
        scope: ['openid', 'email', 'profile'],
        redirect_uri: redirectUri
    });
    res.redirect(authUrl);
});

app.get('/auth/google/callback', async (req, res) => {
    try {
        const code = req.query.code;
        if (!code) {
            return res.status(400).send('Missing auth code from Google.');
        }

        const redirectUri = GOOGLE_REDIRECT_URI || `${getDynamicBaseUrl(req).replace(/\/+$/, '')}/auth/google/callback`;
        const oauthClient = new OAuth2Client(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, redirectUri);
        const { tokens } = await oauthClient.getToken(code);
        oauthClient.setCredentials(tokens);

        const ticket = await oauthClient.verifyIdToken({
            idToken: tokens.id_token,
            audience: GOOGLE_CLIENT_ID
        });

        const payload = ticket.getPayload();
        const email = payload.email.toLowerCase();
        const username = payload.name ? payload.name.replace(/\s+/g, '_').toLowerCase() : email.split('@')[0];
        const profilePic = payload.picture || '';

        if (!isValidGmailEmail(email)) {
            return res.status(400).send('Please use a valid Gmail account.');
        }

        let user = await User.findOne({ email: { $regex: new RegExp(`^${email}$`, 'i') } });
        if (!user) {
            const salt = await bcrypt.genSalt(10);
            const randomPassword = email + Date.now();
            const hashedPassword = await bcrypt.hash(randomPassword, salt);

            user = new User({
                username,
                email,
                role: 'teacher',
                password: hashedPassword,
                profilePic
            });
            await user.save();
        }

        if (user.role !== 'admin' && user.role !== 'teacher') {
            return res.status(403).send('This account type is not supported. Register as a teacher.');
        }
        if (user.isActive === false) {
            return res.status(403).send('This account has been disabled. Please contact the administrator.');
        }

        const frontendBase = process.env.FRONTEND_BASE || getDynamicBaseUrl(req);
        const adminCode = user.role === 'admin' ? createAdminLoginCode(user) : '';
        const teacherCode = user.role === 'teacher' ? createTeacherLoginCode(user) : '';
        const redirectUrl = `${frontendBase}/google-callback.html?id=${encodeURIComponent(user._id)}&username=${encodeURIComponent(user.username)}&email=${encodeURIComponent(user.email)}&role=${encodeURIComponent(user.role)}&profilePic=${encodeURIComponent(profilePic)}${adminCode ? `&adminCode=${encodeURIComponent(adminCode)}` : ''}${teacherCode ? `&teacherCode=${encodeURIComponent(teacherCode)}` : ''}`;
        res.redirect(redirectUrl);
    } catch (err) {
        console.error('Google OAuth callback error:', err);
        res.status(500).send('Google OAuth error. Check server logs.');
    }
});

// ==========================================
// 5. HEALTH CHECK
// ==========================================
app.get('/api/health', (req, res) => {
    res.status(200).json({
        ok: true,
        mongoConnected: isMongoConnected
    });
});

// ==========================================
// 6. API ENDPOINTS
// ==========================================

// Self-hosted QR code generator. The OMR answer sheet embeds a QR code that
// contains the JSON data the Android scanner reads (see parseSheetQr in
// MainActivity.kt). Serving the QR ourselves keeps printing working even
// without internet access to external QR services.
app.get('/api/qr', async (req, res) => {
    try {
        const data = typeof req.query.data === 'string' ? req.query.data.trim() : '';
        if (!data) {
            return res.status(400).json({ message: 'Missing data query parameter.' });
        }
        // The data is meant to be JSON, but we accept any short string so the
        // route stays a generic QR encoder for the answer sheet.
        if (Buffer.byteLength(data, 'utf8') > 4000) {
            return res.status(400).json({ message: 'QR data is too long.' });
        }

        const svg = await QRCode.toString(data, {
            type: 'svg',
            errorCorrectionLevel: 'L',
            margin: 0,
            width: 1440,
            color: { dark: '#000000', light: '#ffffff' }
        });
        res.setHeader('Content-Type', 'image/svg+xml');
        res.setHeader('Cache-Control', 'no-store');
        res.send(svg);
    } catch (err) {
        console.error('QR generation error:', err);
        res.status(500).json({ message: 'Unable to generate QR code.' });
    }
});

// [A] REGISTER ENDPOINT
app.get('/api/quizzes', requireMongo, requireAccount, async (req, res) => {
    try {
        const filter = {
            ...accountOwnerFilter(req),
            ...(req.query.includeArchived === 'true' ? {} : { isArchived: { $ne: true } })
        };
        const quizzes = await Quiz.find(filter).sort({ createdAt: -1 }).lean();
        res.setHeader('Cache-Control', 'no-store');
        res.json(quizzes);
    } catch (err) {
        console.error('Get quizzes error:', err);
        res.status(500).json({ message: 'Unable to load quizzes.' });
    }
});

app.post('/api/quizzes', requireMongo, requireAccount, async (req, res) => {
    try {
        const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
        const totalItems = Number(req.body.totalItems);
        const answerKey = normalizeAnswerKey(req.body.answerKey);
        if (!title || !Number.isInteger(totalItems) || totalItems < 1 || totalItems > 60 ||
            !answerKey || answerKey.length !== totalItems) {
            return res.status(400).json({ message: 'Invalid quiz title, item count, or answer key.' });
        }
        const quiz = await Quiz.create({ ownerId: req.accountUser._id, title, totalItems, answerKey });
        res.status(201).json(quiz);
    } catch (err) {
        console.error('Create quiz error:', err);
        res.status(500).json({ message: 'Unable to create quiz.' });
    }
});

app.delete('/api/quizzes/:id', requireMongo, requireAccount, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ message: 'Invalid quiz ID.' });
        }
        const quiz = await Quiz.findOne({ _id: req.params.id, ...accountOwnerFilter(req) });
        if (!quiz) return res.status(404).json({ message: 'Quiz not found.' });
        const submittedScores = await Score.countDocuments({ quizId: String(quiz._id), ...accountOwnerFilter(req) });
        if (submittedScores > 0) {
            return res.status(409).json({ message: 'This quiz has submitted scores. Archive it instead of deleting it.' });
        }
        await quiz.deleteOne();
        res.json({ message: 'Quiz deleted.' });
    } catch (err) {
        console.error('Delete quiz error:', err);
        res.status(500).json({ message: 'Unable to delete quiz.' });
    }
});

app.put('/api/quizzes/:id', requireMongo, requireAccount, async (req, res) => {
    try {
const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
        const totalItems = Number(req.body.totalItems);
        const answerKey = normalizeAnswerKey(req.body.answerKey);
        if (!title || !Number.isInteger(totalItems) || totalItems < 1 || totalItems > 60 ||
            !answerKey || answerKey.length !== totalItems) {
            return res.status(400).json({ message: 'Invalid quiz title, item count, or answer key.' });
        }
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ message: 'Invalid quiz ID.' });
        }
        const quiz = await Quiz.findOneAndUpdate(
            { _id: req.params.id, ...accountOwnerFilter(req) },
            { title, totalItems, answerKey },
            { new: true, runValidators: true }
        );
        if (!quiz) return res.status(404).json({ message: 'Quiz not found.' });
        res.json(quiz);
    } catch (err) {
        res.status(400).json({ message: 'Unable to update quiz.' });
    }
});

// Store every OMR scan in MongoDB. No limit or automatic retention period is
// applied, so records remain available for long-term history.
app.post('/api/scores', requireMongo, requireAccount, async (req, res) => {
    try {
        const studentName = typeof req.body.studentName === 'string' ? req.body.studentName.trim() : '';
        const studentNumber = typeof req.body.studentNumber === 'string' ? req.body.studentNumber.trim() : '';
        const score = Number(req.body.score);
        const totalItems = Number(req.body.totalItems);
        const quizId = typeof req.body.quizId === 'string' ? req.body.quizId.trim() : '';
        const section = typeof req.body.section === 'string' ? req.body.section.trim() : '';
        const academicYear = typeof req.body.academicYear === 'string' ? req.body.academicYear.trim() : '';
        const recordFileId = typeof req.body.recordFileId === 'string' ? req.body.recordFileId.trim() : '';
        const answers = Array.isArray(req.body.answers) ? req.body.answers.slice(0, totalItems) : [];

        if (!studentName || !quizId || !Number.isInteger(score) || !Number.isInteger(totalItems) ||
            totalItems < 1 || score < 0 || score > totalItems ||
            (req.body.answers !== undefined && !Array.isArray(req.body.answers)) ||
            answers.some((answer) => answer !== null && (typeof answer !== 'number' || !Number.isFinite(answer)))) {
            return res.status(400).json({ success: false, message: 'Invalid score data.' });
        }

        if (!mongoose.isValidObjectId(quizId)) {
            return res.status(404).json({ success: false, message: 'Quiz not found in this account.' });
        }
        const quiz = await Quiz.findOne({ _id: quizId, ...accountOwnerFilter(req) });
        if (!quiz) {
            return res.status(404).json({ success: false, message: 'Quiz not found in this account.' });
        }
        const ownerId = quiz.ownerId || null;
        const owner = ownerId ? await User.findById(ownerId).select('username').lean() : null;
        const teacherAccount = owner?.username || req.accountUser.username;
        const savedScore = await Score.create({
            ownerId,
            teacherAccount,
            studentName,
            studentNumber,
            score,
            totalItems,
            quizId,
            section,
            academicYear,
            recordFileId,
            answers
        });
        res.status(201).json({
            success: true,
            message: 'Score saved permanently.',
            id: savedScore._id
        });
    } catch (err) {
        console.error('Save score error:', err);
        res.status(500).json({ success: false, message: 'Unable to save score.' });
    }
});

app.get('/api/scores', requireMongo, requireAccount, async (req, res) => {
    try {
        const filter = accountOwnerFilter(req);
        for (const key of ['teacherAccount', 'section', 'academicYear', 'recordFileId', 'quizId']) {
            if (typeof req.query[key] === 'string' && req.query[key].trim()) filter[key] = req.query[key].trim();
        }
        res.setHeader('Cache-Control', 'no-store');
        res.json(await Score.find(filter).sort({ createdAt: -1 }).lean());
    } catch (err) {
        console.error('Get scores error:', err);
        res.status(500).json({ message: 'Unable to load scores.' });
    }
});

app.get('/api/scores/item-analysis', requireMongo, requireAccount, async (req, res) => {
    try {
        const quizId = typeof req.query.quizId === 'string' ? req.query.quizId.trim() : '';
        const requestedTeacherAccount = typeof req.query.teacherAccount === 'string' ? req.query.teacherAccount.trim() : '';
        if (!quizId || !mongoose.isValidObjectId(quizId)) {
            return res.status(400).json({ message: 'A valid quizId is required.' });
        }

        const scope = accountOwnerFilter(req);
        const quiz = await Quiz.findOne({ _id: quizId, ...scope }).lean();
        if (!quiz) return res.status(404).json({ message: 'Examination not found.' });

        const answerKey = normalizeAnswerKey(quiz.answerKey);
        if (!answerKey) return res.status(422).json({ message: 'The examination answer key is invalid.' });

        const scoreFilter = { ...scope, quizId };
        if (req.accountIsAdmin && requestedTeacherAccount) {
            scoreFilter.teacherAccount = requestedTeacherAccount;
        }
        const scores = await Score.find(scoreFilter).sort({ createdAt: -1 }).lean();
        const labels = ['A', 'B', 'C', 'D', 'E'];
        const items = answerKey.map((key, index) => {
            const distractorAnalysis = { A: 0, B: 0, C: 0, D: 0, E: 0, Blank: 0 };
            let correctStudents = 0;

            for (const scoreRecord of scores) {
                const answer = Array.isArray(scoreRecord.answers) ? scoreRecord.answers[index] : null;
                if (answer === null || answer === undefined || answer === '') {
                    distractorAnalysis.Blank += 1;
                    continue;
                }

                const choice = Number(answer);
                if (Number.isInteger(choice) && choice >= 0 && choice < labels.length) {
                    distractorAnalysis[labels[choice]] += 1;
                }
                if (Number.isFinite(choice) && choice === key.a) correctStudents += 1;
            }

            const incorrectStudents = scores.length - correctStudents;
            return {
                itemNumber: index + 1,
                correctAnswerKey: labels[key.a] || String(key.a),
                correctStudents,
                incorrectStudents,
                percentageCorrect: scores.length ? +(correctStudents / scores.length * 100).toFixed(2) : 0,
                distractorAnalysis
            };
        });

        res.setHeader('Cache-Control', 'no-store');
        res.json({
            quizId,
            teacherAccount: req.accountIsAdmin ? requestedTeacherAccount : req.accountUser.username,
            totalStudentsScanned: scores.length,
            items
        });
    } catch (err) {
        console.error('Score item analysis error:', err);
        res.status(500).json({ message: 'Unable to calculate item analysis.' });
    }
});

// Live item analysis from submitted per-question answers.
app.get('/api/item-analysis', requireMongo, requireAccount, async (req, res) => {
    try {
        const quizId = typeof req.query.quizId === 'string' ? req.query.quizId.trim() : '';
        const section = typeof req.query.section === 'string' ? req.query.section.trim() : '';
        if (!quizId) return res.status(400).json({ message: 'quizId is required.' });
        if (!mongoose.isValidObjectId(quizId)) return res.status(400).json({ message: 'Invalid quizId.' });
        const scope = accountOwnerFilter(req);
        const quiz = await Quiz.findOne({ _id: quizId, ...scope }).lean();
        if (!quiz) return res.status(404).json({ message: 'Examination not found.' });
        const filter = { ...scope, quizId };
        if (section) filter.section = section;
        const scores = await Score.find(filter).sort({ score: -1, createdAt: 1 }).lean();
        const attempts = scores.filter((s) => Array.isArray(s.answers) && s.answers.length);
        const key = normalizeAnswerKey(quiz.answerKey) || [];
        const items = key.map((answerKey, index) => {
            const answered = attempts.filter((s) => s.answers[index] !== null && s.answers[index] !== undefined && s.answers[index] !== '');
            const correct = answered.filter((s) => String(s.answers[index]) === String(answerKey.a)).length;
            const wrong = answered.length - correct;
            const p = answered.length ? correct / answered.length : 0;
            const sorted = attempts.slice().sort((a, b) => b.score - a.score);
            const groupSize = Math.max(1, Math.floor(sorted.length * 0.27));
            const high = sorted.slice(0, groupSize);
            const low = sorted.slice(-groupSize);
            const highP = high.length ? high.filter((s) => String(s.answers[index]) === String(answerKey.a)).length / high.length : 0;
            const lowP = low.length ? low.filter((s) => String(s.answers[index]) === String(answerKey.a)).length / low.length : 0;
            const distractors = {};
            answered.filter((s) => String(s.answers[index]) !== String(answerKey.a)).forEach((s) => {
                const value = String(s.answers[index]); distractors[value] = (distractors[value] || 0) + 1;
            });
            const topDistractor = Object.entries(distractors).sort((a, b) => b[1] - a[1])[0] || null;
            const discrimination = highP - lowP;
            let recommendation = 'RETAIN';
            if (discrimination < 0 || (p < 0.2 && discrimination < 0.1)) recommendation = 'REMOVE';
            else if (discrimination < 0.2) recommendation = 'REVISE';
            else if (p < 0.3) recommendation = 'REVIEW';
            return { questionNumber: index + 1, correct, wrong, answered: answered.length, unanswered: Math.max(0, attempts.length - answered.length), correctPercentage: +(p * 100).toFixed(2), wrongPercentage: +(answered.length ? wrong / answered.length * 100 : 0).toFixed(2), difficultyIndex: +p.toFixed(4), difficulty: p >= .7 ? 'Easy' : p >= .3 ? 'Moderate' : 'Difficult', discriminationIndex: +discrimination.toFixed(4), correctAnswer: answerKey.a, distractors, mostSelectedWrongAnswer: topDistractor ? { answer: topDistractor[0], count: topDistractor[1] } : null, recommendation };
        });
        const avg = (field) => items.length ? +(items.reduce((n, i) => n + i[field], 0) / items.length).toFixed(2) : 0;
        res.json({ quiz: { id: quiz._id, title: quiz.title, totalItems: quiz.totalItems }, section: section || 'All Sections', totalStudents: attempts.length, totalSubmitted: scores.length, totalQuestions: items.length, averageCorrect: avg('correctPercentage'), averageWrong: avg('wrongPercentage'), overallDifficulty: avg('difficultyIndex'), recommendations: { retain: items.filter(i => i.recommendation === 'RETAIN').length, revise: items.filter(i => i.recommendation === 'REVISE').length, review: items.filter(i => i.recommendation === 'REVIEW').length, remove: items.filter(i => i.recommendation === 'REMOVE').length }, items });
    } catch (err) { console.error('Item analysis error:', err); res.status(500).json({ message: 'Unable to calculate item analysis.' }); }
});

// Delete every score belonging to one dashboard folder.
app.delete('/api/scores/folder', requireMongo, requireAccount, async (req, res) => {
    try {
        const section = typeof req.body.section === 'string' ? req.body.section.trim() : '';
        const academicYear = typeof req.body.academicYear === 'string' ? req.body.academicYear.trim() : '';
        const quizId = typeof req.body.quizId === 'string' ? req.body.quizId.trim() : '';
        const filter = { ...accountOwnerFilter(req) };
        if (quizId) {
            if (!mongoose.isValidObjectId(quizId)) return res.status(400).json({ message: 'Invalid quiz ID.' });
            const quiz = await Quiz.findOne({ _id: quizId, ...accountOwnerFilter(req) }).select('_id').lean();
            if (!quiz) return res.status(404).json({ message: 'Quiz not found in this account.' });
            filter.quizId = quizId;
        } else {
            filter.section = section;
            filter.academicYear = academicYear;
        }
        const result = await Score.deleteMany(filter);
        res.json({ message: 'Folder scores deleted.', deletedCount: result.deletedCount });
    } catch (err) {
        console.error('Delete folder scores error:', err);
        res.status(500).json({ message: 'Unable to delete folder scores.' });
    }
});

app.delete('/api/scores/:id', requireMongo, requireAccount, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid score ID.' });
        const result = await Score.deleteOne({ _id: req.params.id, ...accountOwnerFilter(req) });
        if (!result.deletedCount) return res.status(404).json({ message: 'Score record not found.' });
        res.json({ message: 'Score deleted.' });
    } catch (err) { res.status(500).json({ message: 'Unable to delete score.' }); }
});

app.get('/api/record-files', requireMongo, requireAccount, async (req, res) => {
    try {
        res.setHeader('Cache-Control', 'no-store');
        res.json(await RecordFile.find(accountOwnerFilter(req)).sort({ createdAt: -1 }).lean());
    }
    catch (err) { res.status(500).json({ message: 'Unable to load record files.' }); }
});

app.post('/api/record-files', requireMongo, requireAccount, async (req, res) => {
    try {
        const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
        const section = typeof req.body.section === 'string' ? req.body.section.trim() : '';
        const academicYear = typeof req.body.academicYear === 'string' ? req.body.academicYear.trim() : '';
        if (!title || !section || !academicYear) return res.status(400).json({ message: 'File name, section, and school year are required.' });
        res.status(201).json(await RecordFile.create({
            ownerId: req.accountUser._id,
            title,
            section,
            academicYear
        }));
    } catch (err) { res.status(500).json({ message: 'Unable to create record file.' }); }
});

app.delete('/api/record-files/:id', requireMongo, requireAccount, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ message: 'Invalid record file ID.' });
        }
        const deleted = await RecordFile.findOneAndDelete({
            _id: req.params.id,
            ...accountOwnerFilter(req)
        });
        if (!deleted) return res.status(404).json({ message: 'Record file not found.' });
        res.json({ message: 'Record file deleted.' });
    } catch (err) { res.status(400).json({ message: 'Invalid record file ID.' }); }
});

app.post('/api/teacher/auth/exchange', requireMongo, async (req, res) => {
    const code = typeof req.body.code === 'string' ? req.body.code : '';
    const login = teacherLoginCodes.get(code);
    teacherLoginCodes.delete(code);
    if (!login || login.expiresAt <= Date.now()) {
        return res.status(401).json({ message: 'Teacher sign-in code is invalid or expired.' });
    }

    try {
        const user = await User.findById(login.userId);
        if (!user || user.role !== 'teacher' || user.isActive === false) {
            return res.status(403).json({ message: 'Teacher account is unavailable.' });
        }
        res.setHeader('Cache-Control', 'no-store');
        res.json({ accessToken: createTeacherSession(user) });
    } catch (err) {
        console.error('Teacher sign-in exchange error:', err);
        res.status(500).json({ message: 'Unable to complete teacher sign-in.' });
    }
});

app.post('/api/auth/logout', requireMongo, requireAccount, (req, res) => {
    teacherSessions.delete(req.accountSessionToken);
    adminSessions.delete(req.accountSessionToken);
    res.json({ message: 'Account session ended.' });
});

app.post('/api/admin/auth/exchange', requireMongo, async (req, res) => {
    const code = typeof req.body.code === 'string' ? req.body.code : '';
    const login = adminLoginCodes.get(code);
    adminLoginCodes.delete(code);
    if (!login || login.expiresAt <= Date.now()) {
        return res.status(401).json({ message: 'Admin sign-in code is invalid or expired.' });
    }

    try {
        const user = await User.findById(login.userId);
        if (!user || user.role !== 'admin' || user.isActive === false) {
            return res.status(403).json({ message: 'Administrator access is required.' });
        }
        res.setHeader('Cache-Control', 'no-store');
        res.json({ accessToken: createAdminSession(user) });
    } catch (err) {
        console.error('Admin sign-in exchange error:', err);
        res.status(500).json({ message: 'Unable to complete administrator sign-in.' });
    }
});

app.post('/api/admin/auth/logout', requireMongo, requireAdmin, (req, res) => {
    adminSessions.delete(req.adminSessionToken);
    res.json({ message: 'Admin session ended.' });
});

app.get('/api/admin/users', requireMongo, requireAdmin, async (req, res) => {
    try {
        const users = await User.find({ role: 'teacher' })
            .select('_id username email role isActive createdAt')
            .sort({ createdAt: -1, username: 1 })
            .lean();
        res.setHeader('Cache-Control', 'no-store');
        res.json(users.map(serializeUser));
    } catch (err) {
        console.error('Admin user list error:', err);
        res.status(500).json({ message: 'Unable to load users.' });
    }
});

app.get('/api/admin/quizzes', requireMongo, requireAdmin, async (req, res) => {
    try {
        const quizzes = await Quiz.find().sort({ createdAt: -1 }).lean();
        const quizIds = quizzes.map((quiz) => String(quiz._id));
        const counts = quizIds.length
            ? await Score.aggregate([
                { $match: { quizId: { $in: quizIds } } },
                { $group: { _id: '$quizId', count: { $sum: 1 } } }
            ])
            : [];
        const countByQuizId = new Map(counts.map((entry) => [entry._id, entry.count]));
        res.setHeader('Cache-Control', 'no-store');
        res.json(quizzes.map((quiz) => ({
            id: String(quiz._id),
            title: quiz.title,
            totalItems: quiz.totalItems,
            answerKey: quiz.answerKey,
            createdAt: quiz.createdAt || (quiz._id && quiz._id.getTimestamp ? quiz._id.getTimestamp() : null),
            isArchived: quiz.isArchived === true,
            submittedScores: countByQuizId.get(String(quiz._id)) || 0
        })));
    } catch (err) {
        console.error('Admin quiz list error:', err);
        res.status(500).json({ message: 'Unable to load quizzes.' });
    }
});

app.post('/api/admin/quizzes', requireMongo, requireAdmin, async (req, res) => {
    try {
        const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
        const totalItems = Number(req.body.totalItems);
        const answerKey = normalizeAnswerKey(req.body.answerKey);
        if (!title || title.length > 160 || !Number.isInteger(totalItems) || totalItems < 1 || totalItems > 60 ||
            !answerKey || answerKey.length !== totalItems) {
            return res.status(400).json({ message: 'Invalid quiz title, item count, or answer key.' });
        }
        const quiz = await Quiz.create({
            ownerId: req.adminUser._id,
            title,
            totalItems,
            answerKey
        });
        res.status(201).json({ id: String(quiz._id), title: quiz.title, totalItems: quiz.totalItems });
    } catch (err) {
        console.error('Admin create quiz error:', err);
        res.status(500).json({ message: 'Unable to create quiz.' });
    }
});

app.put('/api/admin/quizzes/:id', requireMongo, requireAdmin, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ message: 'Invalid quiz ID.' });
        }
        const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
        const totalItems = Number(req.body.totalItems);
        const answerKey = normalizeAnswerKey(req.body.answerKey);
        if (!title || title.length > 160 || !Number.isInteger(totalItems) || totalItems < 1 || totalItems > 60 ||
            !answerKey || answerKey.length !== totalItems) {
            return res.status(400).json({ message: 'Invalid quiz title, item count, or answer key.' });
        }
        const quiz = await Quiz.findByIdAndUpdate(
            req.params.id,
            { title, totalItems, answerKey },
            { new: true, runValidators: true }
        );
        if (!quiz) return res.status(404).json({ message: 'Quiz not found.' });
        res.json({ id: String(quiz._id), title: quiz.title, totalItems: quiz.totalItems });
    } catch (err) {
        console.error('Admin update quiz error:', err);
        res.status(500).json({ message: 'Unable to update quiz.' });
    }
});

app.patch('/api/admin/quizzes/:id/archive', requireMongo, requireAdmin, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ message: 'Invalid quiz ID.' });
        }
        if (!req.body || typeof req.body.isArchived !== 'boolean') {
            return res.status(400).json({ message: 'Archive status must be true or false.' });
        }
        const quiz = await Quiz.findByIdAndUpdate(
            req.params.id,
            { isArchived: req.body.isArchived },
            { new: true, runValidators: true }
        );
        if (!quiz) return res.status(404).json({ message: 'Quiz not found.' });
        res.json({ id: String(quiz._id), isArchived: quiz.isArchived === true });
    } catch (err) {
        console.error('Admin archive quiz error:', err);
        res.status(500).json({ message: 'Unable to update quiz archive status.' });
    }
});

app.delete('/api/admin/quizzes/:id', requireMongo, requireAdmin, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ message: 'Invalid quiz ID.' });
        }
        const quiz = await Quiz.findById(req.params.id);
        if (!quiz) return res.status(404).json({ message: 'Quiz not found.' });
        const submittedScores = await Score.countDocuments({ quizId: String(quiz._id) });
        if (submittedScores > 0) {
            return res.status(409).json({
                message: `This quiz has ${submittedScores} submitted score(s). Archive it instead of deleting it.`,
                submittedScores
            });
        }
        await quiz.deleteOne();
        res.json({ message: 'Quiz deleted.' });
    } catch (err) {
        console.error('Admin delete quiz error:', err);
        res.status(500).json({ message: 'Unable to delete quiz.' });
    }
});

app.patch('/api/admin/users/:id', requireMongo, requireAdmin, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ message: 'Invalid user ID.' });
        }
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ message: 'User not found.' });
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};

        if (String(user._id) === String(req.adminUser._id) && body.isActive === false) {
            return res.status(400).json({ message: 'You cannot disable your own administrator account.' });
        }
        if (user.role !== 'teacher') {
            return res.status(403).json({ message: 'Only teacher accounts can be enabled or disabled.' });
        }
        if (typeof body.isActive !== 'boolean' || Object.keys(body).some((key) => key !== 'isActive')) {
            return res.status(400).json({ message: 'Provide only an enabled or disabled account status.' });
        }
        user.isActive = body.isActive;

        await user.save();
        if (!user.isActive) revokeUserSessions(user._id);
        res.json({ user: serializeUser(user) });
    } catch (err) {
        console.error('Admin teacher status update error:', err);
        res.status(500).json({ message: 'Unable to update teacher status.' });
    }
});

app.post('/api/admin/users/:id/reset-password', requireMongo, requireAdmin, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ message: 'Invalid user ID.' });
        }
        const password = req.body && typeof req.body.password === 'string' ? req.body.password : '';
        if (password.length < 8) {
            return res.status(400).json({ message: 'Password must be at least 8 characters.' });
        }
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ message: 'User not found.' });
        if (user.role !== 'teacher') {
            return res.status(403).json({ message: 'Only teacher account passwords can be reset here.' });
        }

        user.password = await bcrypt.hash(password, 12);
        await user.save();
        revokeUserSessions(user._id);
        res.json({ message: 'Teacher password reset successfully.' });
    } catch (err) {
        console.error('Admin password reset error:', err);
        res.status(500).json({ message: 'Unable to reset teacher password.' });
    }
});

app.delete('/api/admin/users/:id', requireMongo, requireAdmin, async (req, res) => {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) {
            return res.status(400).json({ message: 'Invalid user ID.' });
        }
        if (String(req.params.id) === String(req.adminUser._id)) {
            return res.status(400).json({ message: 'You cannot delete your own administrator account.' });
        }
        const user = await User.findById(req.params.id);
        if (!user) return res.status(404).json({ message: 'User not found.' });
        if (user.role !== 'teacher') {
            return res.status(403).json({ message: 'Only teacher accounts can be deleted here.' });
        }

        revokeUserSessions(user._id);
        await user.deleteOne();
        res.json({ message: 'Teacher account deleted.' });
    } catch (err) {
        console.error('Admin delete user error:', err);
        res.status(500).json({ message: 'Unable to delete teacher account.' });
    }
});

app.post('/api/register', requireMongo, async (req, res) => {
    try {
        const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
        if (Object.prototype.hasOwnProperty.call(body, 'role') && body.role !== 'teacher') {
            return res.status(400).json({ message: 'Public registration is for teacher accounts only.' });
        }
        const { username, email, password } = body;
        const normalizedUsername = username.trim().toLowerCase();
        const normalizedEmail = email.trim().toLowerCase();

        if (!isValidGmailEmail(normalizedEmail)) {
            return res.status(400).json({ message: 'Please use a valid Gmail address ending in @gmail.com.' });
        }

        const existingUser = await User.findOne({
            $or: [
                { username: { $regex: new RegExp(`^${normalizedUsername}$`, 'i') } },
                { email: normalizedEmail }
            ]
        });
        if (existingUser) {
            return res.status(400).json({ message: 'Username or Gmail address is already taken.' });
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(password, salt);

        const newUser = new User({
            username: username.trim(),
            email: normalizedEmail,
            role: 'teacher',
            password: hashedPassword
        });

        await newUser.save();
        res.status(201).json({ message: `Teacher account registered successfully for ${username}!` });

    } catch (err) {
        console.error('Register Error:', err);
        res.status(500).json({ message: 'Server error during registration.' });
    }
});

// [B] LOGIN ENDPOINT
app.post('/api/login', async (req, res) => {
    try {
        const { username, password } = req.body;
        const loginInput = username.trim();
        const normalizedUsername = loginInput.toLowerCase();

        if (!isMongoConnected) {
            return res.status(503).json({ message: 'Database is unavailable. Please make sure MongoDB is running or MONGODB_URI is set correctly.' });
        }

        if (loginInput.includes('@') && !isValidGmailEmail(loginInput)) {
            return res.status(400).json({ message: 'Please use a valid Gmail address for login.' });
        }

        let user;
        if (loginInput.includes('@')) {
            user = await User.findOne({ email: { $regex: new RegExp(`^${loginInput.trim().toLowerCase()}$`, 'i') } });
        } else {
            user = await User.findOne({ username: { $regex: new RegExp(`^${normalizedUsername}$`, 'i') } });
        }

        if (!user) {
            return res.status(400).json({ message: 'Invalid Teacher Username or Password.' });
        }

        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) {
            return res.status(400).json({ message: 'Invalid Teacher Username or Password.' });
        }
        if (user.role !== 'admin' && user.role !== 'teacher') {
            return res.status(403).json({ message: 'This account type is not supported. Register as a teacher.' });
        }
        if (user.isActive === false) {
            return res.status(403).json({ message: 'This account has been disabled. Please contact the administrator.' });
        }

        const response = {
            message: 'Login Successful!',
            role: user.role,
            user: {
                id: user._id,
                username: user.username,
                email: user.email,
                role: user.role
            }
        };
        if (user.role === 'admin') {
            res.setHeader('Cache-Control', 'no-store');
            response.adminAccessToken = createAdminSession(user);
        } else {
            res.setHeader('Cache-Control', 'no-store');
            response.teacherAccessToken = createTeacherSession(user);
        }
        res.status(200).json(response);

    } catch (err) {
        console.error('Login Error:', err);
        res.status(500).json({ message: 'Server error during login.' });
    }
});

// [C.1] VERIFY ACCOUNT ENDPOINT
app.post('/api/verify-account', requireMongo, async (req, res) => {
    try {
        const { username, email } = req.body;
        const normalizedUsername = username.trim().toLowerCase();
        const normalizedEmail = email.trim().toLowerCase();

        const user = await User.findOne({
            role: 'teacher',
            username: { $regex: new RegExp(`^${normalizedUsername}$`, 'i') },
            email: { $regex: new RegExp(`^${normalizedEmail}$`, 'i') }
        });

        if (!user) {
            return res.status(404).json({ message: 'No matching teacher account found.' });
        }

        res.status(200).json({ message: 'Account verified. Proceed to change password.' });

    } catch (err) {
        console.error('Verification Error:', err);
        res.status(500).json({ message: 'Server error during verification.' });
    }
});

// [C.2] RESET PASSWORD ENDPOINT
app.post('/api/reset-password', requireMongo, async (req, res) => {
    try {
        const { username, newPassword } = req.body;
        const normalizedUsername = username.trim().toLowerCase();

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(newPassword, salt);

        const updatedUser = await User.findOneAndUpdate(
            { role: 'teacher', username: { $regex: new RegExp(`^${normalizedUsername}$`, 'i') } },
            { password: hashedPassword },
            { new: true }
        );

        if (!updatedUser) {
            return res.status(400).json({ message: 'Failed to update password. User not found.' });
        }

        res.status(200).json({ message: 'Password updated successfully!' });

    } catch (err) {
        console.error('Reset Password Error:', err);
        res.status(500).json({ message: 'Server error while resetting password.' });
    }
});

// [D] GOOGLE-LIKE GMAIL LOGIN ENDPOINT
app.post('/api/google-login', requireMongo, async (req, res) => {
    try {
        const { email } = req.body;
        const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';

        if (!isValidGmailEmail(normalizedEmail)) {
            return res.status(400).json({ message: 'Please use a valid Gmail address ending in @gmail.com.' });
        }

        let user = await User.findOne({ email: { $regex: new RegExp(`^${normalizedEmail}$`, 'i') } });

        if (!user) {
            const username = normalizedEmail.split('@')[0];
            const salt = await bcrypt.genSalt(10);
            const hashedPassword = await bcrypt.hash(normalizedEmail, salt);

            user = new User({
                username,
                email: normalizedEmail,
                role: 'teacher',
                password: hashedPassword
            });

            await user.save();
        }

        if (user.role !== 'admin' && user.role !== 'teacher') {
            return res.status(403).json({ message: 'This account type is not supported. Register as a teacher.' });
        }
        if (user.isActive === false) {
            return res.status(403).json({ message: 'This account has been disabled. Please contact the administrator.' });
        }

        const response = {
            message: 'Google-like login successful.',
            user: {
                id: user._id,
                username: user.username,
                email: user.email,
                role: user.role
            }
        };
        if (user.role === 'admin') {
            res.setHeader('Cache-Control', 'no-store');
            response.adminAccessToken = createAdminSession(user);
        } else {
            res.setHeader('Cache-Control', 'no-store');
            response.teacherAccessToken = createTeacherSession(user);
        }
        res.status(200).json(response);
    } catch (err) {
        console.error('Google Login Error:', err);
        res.status(500).json({ message: 'Server error during Google login.' });
    }
});

app.get('/google-callback.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'google-callback.html'));
});

// ==========================================
// 7. SIMULAN ANG SERVER
// ==================================
if (require.main === module) {
    app.listen(PORT, HOST, () => {
        console.log(`Server is running on port ${PORT}`);
        console.log(`Local URL: http://localhost:${PORT}`);
        console.log(`LAN URL: http://<your-LAN-IP>:${PORT}`);
    });
}

module.exports = app;

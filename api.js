(function () {
    const configuredBase = window.SCAN_CHECK_API_BASE;
    if (typeof configuredBase === 'string' && configuredBase.trim()) {
        window.scanCheckApiBase = configuredBase.trim().replace(/\/+$/, '');
    } else if (window.location.protocol === 'file:' ||
        !window.location.hostname ||
        window.location.hostname === '0.0.0.0' ||
        window.location.hostname === '::') {
        window.scanCheckApiBase = 'http://127.0.0.1:5000';
    } else {
        // Use the same host and port as the page. This keeps the frontend
        // connected when the local launcher uses a non-default port.
        window.scanCheckApiBase = window.location.origin;
    }

    window.scanCheckApiUrl = function (path) {
        return `${window.scanCheckApiBase}/${String(path).replace(/^\/+/, '')}`;
    };

    window.scanCheckFetch = function (input, init) {
        const options = init || {};
        const headers = new Headers(input instanceof Request ? input.headers : undefined);
        new Headers(options.headers || undefined).forEach((value, key) => headers.set(key, value));

        const requestUrl = input instanceof Request ? input.url : input;
        const target = new URL(requestUrl, window.location.href);
        const apiOrigin = new URL(window.scanCheckApiBase, window.location.href).origin;
        const token = localStorage.getItem('currentScanCheckAdminToken') ||
            localStorage.getItem('currentScanCheckTeacherToken');
        if (target.origin === apiOrigin && target.pathname.startsWith('/api/') &&
            token && !headers.has('Authorization')) {
            headers.set('Authorization', `Bearer ${token}`);
        }

        return window.fetch(input, Object.assign({}, options, { headers })).then((response) => {
            if (response.status === 401 && target.origin === apiOrigin &&
                target.pathname.startsWith('/api/') &&
                localStorage.getItem('currentScanCheckUser')) {
                localStorage.removeItem('currentScanCheckUser');
                localStorage.removeItem('currentScanCheckAdminToken');
                localStorage.removeItem('currentScanCheckTeacherToken');
                window.location.href = '/log.html';
            }
            return response;
        });
    };

    window.scanCheckUserStorageKey = function (key) {
        let userId = 'guest';
        try {
            const user = JSON.parse(localStorage.getItem('currentScanCheckUser') || 'null');
            if (user && (user.id || user.username)) userId = String(user.id || user.username);
        } catch (error) {
            console.error('Unable to read the current account for local storage:', error);
        }
        return `${key}_${encodeURIComponent(userId)}`;
    };
})();

// Shared sidebar Account dropdown behavior.
document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('.dropdown-btn').forEach((button) => {
        const profileLink = button.nextElementSibling;
        if (!profileLink || !profileLink.matches('a')) return;
        profileLink.style.display = 'none';
        button.setAttribute('aria-expanded', 'false');
        button.addEventListener('click', () => {
            const open = profileLink.style.display === 'block';
            profileLink.style.display = open ? 'none' : 'block';
            button.setAttribute('aria-expanded', String(!open));
        });
    });
});

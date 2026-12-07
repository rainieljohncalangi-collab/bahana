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

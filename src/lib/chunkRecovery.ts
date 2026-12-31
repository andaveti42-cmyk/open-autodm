// Static bootstrap runs even when the React bundle itself cannot load.
// Never interpolate request data or reload a form that the user has edited.
export const chunkRecovery = String.raw`
(function () {
  var key = 'autodm:chunk-reload';
  var edited = false, attempted = false;
  window.addEventListener('input', function () { edited = true; }, true);
  window.addEventListener('submit', function () { edited = true; }, true);
  function recover() {
    if (attempted || edited || navigator.onLine === false) return;
    if (/^\/(?:api|auth)(?:\/|$)/.test(location.pathname)) return;
    try {
      var last = Number(sessionStorage.getItem(key));
      if (last && Date.now() - last < 120000) return;
      sessionStorage.setItem(key, String(Date.now()));
    } catch (_) { return; }
    attempted = true;
    location.reload();
  }
  function check(error) {
    if (error && (error.name === 'ChunkLoadError' ||
        /Loading chunk [\w-]+ failed/.test(error.message || ''))) recover();
  }
  window.addEventListener('error', function (event) {
    var el = event.target;
    if (el && el.tagName === 'SCRIPT' && el.src &&
        el.src.indexOf(location.origin + '/_next/static/chunks/') === 0) recover();
    else check(event.error);
  }, true);
  window.addEventListener('unhandledrejection', function (event) { check(event.reason); });
})();
`;

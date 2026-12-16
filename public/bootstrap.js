// Only included on the dedicated local preview origin. No fallback to the owner API.
(() => {
  const http = window.fetch.bind(window);
  const client = import('/connect/browser.js');
  window.__TERM2_TRANSPORT__ = async (request) => (await client).remote(request);
  if (document.currentScript?.dataset.transport === 'request-v1') return;
  window.fetch = async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return http(input, options);
    return (await client).remote(new Request(input, options));
  };
})();

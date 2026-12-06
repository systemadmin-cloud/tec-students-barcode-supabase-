/* TEC Supabase Edge Function client.
   The login token (from auth.js) is attached automatically to every request. */
/* Open the connection (DNS + TLS) to Supabase as soon as the page loads, so the first scan does not pay for it. */
(function () {
  try {
    const l = document.createElement('link'); l.rel = 'preconnect'; l.href = new URL(window.TEC_API_URL).origin; l.crossOrigin = 'anonymous';
    document.head.appendChild(l);
  } catch (_) {}
})();

window.TEC_SUPABASE_API = async function (payload) {
  const url = window.TEC_API_URL;
  const key = window.TEC_SUPABASE_ANON_KEY;

  if (!url || !key) {
    return { ok: false, message: 'Supabase is not configured. Check supabase-config.js.' };
  }

  const body = Object.assign({}, payload || {});
  if (!body.token && window.TEC_AUTH) body.token = window.TEC_AUTH.token();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: Object.assign(
        { 'Content-Type': 'application/json', 'apikey': key },
        // Run the function in the same region as the database (set in supabase-config.js).
        window.TEC_FUNCTION_REGION ? { 'x-region': window.TEC_FUNCTION_REGION } : {}
      ),
      body: JSON.stringify(body),
      signal: controller.signal
    });

    const text = await response.text();
    let result;
    try {
      result = JSON.parse(text);
    } catch {
      return { ok: false, message: 'Supabase returned a non-JSON response (HTTP ' + response.status + '). Check that the tec-api function is deployed.' };
    }

    if (result && result.code === 'AUTH' && window.TEC_AUTH && body.action !== 'login') {
      window.TEC_AUTH.expired();
    }

    if (!response.ok) {
      let message = result.message || result.error || ('Supabase request failed: HTTP ' + response.status);
      if (/not supported/i.test(message)) {
        message += ' - The server function is out of date. Deploy it again: npx.cmd supabase functions deploy tec-api (from the latest project folder).';
      }
      return Object.assign({}, result, { ok: false, message });
    }
    return result;
  } catch (error) {
    return {
      ok: false,
      message: error.name === 'AbortError'
        ? 'Supabase request timed out. Check your connection.'
        : 'Supabase request failed: ' + error.message
    };
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Privacy-respecting SHA-256 Browser Device Fingerprint (zero intrusive tracking).
 * Helps flag repeat scammers rotating VPNs / mobile IPs to open multiple fake accounts.
 */
(function () {
  let cachedFp = '';

  async function computeDeviceFingerprint() {
    if (cachedFp) return cachedFp;
    try {
      const saved = sessionStorage.getItem('lv_device_fp');
      if (saved && /^[0-9a-f]{64}$/.test(saved)) {
        cachedFp = saved;
        return saved;
      }
      const traits = [
        navigator.platform || '',
        navigator.language || '',
        String(navigator.hardwareConcurrency || ''),
        String(navigator.deviceMemory || ''),
        `${screen.width || 0}x${screen.height || 0}x${screen.colorDepth || 0}`,
        Intl.DateTimeFormat().resolvedOptions().timeZone || '',
        String(navigator.maxTouchPoints || 0),
      ].join('|');
      const data = new TextEncoder().encode(`gvn-fp-v1:${traits}`);
      const digest = await crypto.subtle.digest('SHA-256', data);
      const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
      cachedFp = hex;
      sessionStorage.setItem('lv_device_fp', hex);
      return hex;
    } catch {
      return '';
    }
  }

  window.LVDeviceFingerprint = { get: computeDeviceFingerprint };
})();

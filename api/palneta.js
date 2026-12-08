export default async function handler(req, res) {
  const protocol = req.headers["x-forwarded-proto"] || "https";
  const host = req.headers.host;
  const workerOrigin = `${protocol}://${host}/api/palneta`;

  const refererUrl = "https://palneta.pl" + "/tv/";
  const apiUrl = "https://palneta.pl" + "/api/tv.php";

  const baseHeaders = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Referer": refererUrl,
    "Origin": "https://palneta.pl",
    "Accept-Language": "pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7"
  };

  function extractCookies(response, cookieJar) {
    const rawSetCookie = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
    if (rawSetCookie.length === 0 && response.headers.get("set-cookie")) {
      rawSetCookie.push(response.headers.get("set-cookie"));
    }
    for (const raw of rawSetCookie) {
      const part = raw.split(";")[0].trim();
      const eqIdx = part.indexOf("=");
      if (eqIdx > 0) {
        cookieJar[part.substring(0, eqIdx)] = part.substring(eqIdx + 1);
      }
    }
  }

  function formatCookieHeader(cookieJar) {
    return Object.entries(cookieJar).map(([k, v]) => `${k}=${v}`).join("; ");
  }

  // 1. Proxy dla pod-playlist (main_stream.m3u8) oraz fragmentów wideo (.ts)
  if (req.query.proxy) {
    const targetUrl = req.query.proxy;
    const cookieStr = req.query.c || "";

    try {
      const cookieJar = {};
      if (cookieStr) {
        cookieStr.split("; ").forEach(pair => {
          const idx = pair.indexOf("=");
          if (idx > 0) cookieJar[pair.substring(0, idx)] = pair.substring(idx + 1);
        });
      }

      if (targetUrl.includes(".m3u8")) {
        try {
          const hbRes = await fetch(apiUrl, {
            headers: {
              ...baseHeaders,
              "Cookie": formatCookieHeader(cookieJar),
              "Accept": "application/json, */*"
            }
          });
          extractCookies(hbRes, cookieJar);
        } catch (e) {}
      }

      const proxyRes = await fetch(targetUrl, {
        headers: { ...baseHeaders, "Cookie": formatCookieHeader(cookieJar) }
      });
      extractCookies(proxyRes, cookieJar);
      const updatedCookieStr = formatCookieHeader(cookieJar);
      const contentType = proxyRes.headers.get("content-type") || "";

      if (targetUrl.includes(".m3u8") || contentType.includes("mpegurl")) {
        const subPlaylist = await proxyRes.text();
        const rewrittenSub = subPlaylist.split("\n").map(line => {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith("#")) return line;
          const fullUrl = new URL(trimmed, targetUrl).href;
          return `${workerOrigin}?proxy=${encodeURIComponent(fullUrl)}&c=${encodeURIComponent(updatedCookieStr)}`;
        }).join("\n");

        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Access-Control-Allow-Origin", "*");
        return res.status(200).send(rewrittenSub);
      }

      const arrayBuffer = await proxyRes.arrayBuffer();
      res.setHeader("Content-Type", "video/MP2T");
      res.setHeader("Access-Control-Allow-Origin", "*");
      return res.status(proxyRes.status).send(Buffer.from(arrayBuffer));
    } catch (e) {
      return res.status(500).send("Błąd proxy: " + e.message);
    }
  }

  // 2. Zbiorcza lista wszystkich 4 kanałów
  const ch = (req.query.ch || "playlist").toLowerCase();
  if (ch === "playlist") {
    const m3u = [
      "#EXTM3U",
      "#EXTINF:-1,Palneta TV 1",
      `${workerOrigin}?ch=palneta1&f=.m3u8`,
      "#EXTINF:-1,Palneta TV 2",
      `${workerOrigin}?ch=palneta2&f=.m3u8`,
      "#EXTINF:-1,Grajek Oldskul",
      `${workerOrigin}?ch=grajek&f=.m3u8`,
      "#EXTINF:-1,Grajek Xmas",
      `${workerOrigin}?ch=xmas&f=.m3u8`
    ].join("\n");

    res.setHeader("Content-Type", "audio/x-mpegurl; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(m3u);
  }

  const channels = {
    "palneta1": "palnetatv",
    "palneta2": "palnetatv2",
    "grajek": "grajek-oldskul",
    "xmas": "grajek-xmas"
  };

  const channelPath = channels[ch];
  if (!channelPath) {
    return res.status(404).send("Nieznany kanał.");
  }

  // 3. Pobranie tokena i diagnoza odpowiedzi
  try {
    const cookieJar = {};

    const initRes = await fetch(refererUrl, { headers: baseHeaders });
    extractCookies(initRes, cookieJar);

    const apiRes = await fetch(apiUrl, {
      headers: {
        ...baseHeaders,
        "Cookie": formatCookieHeader(cookieJar),
        "Accept": "application/json, */*",
        "X-Requested-With": "XMLHttpRequest"
      }
    });
    extractCookies(apiRes, cookieJar);

    const apiText = await apiRes.text();
    // Szukamy tokena w dowolnym formacie (zwykłym lub zakodowanym w JSON-ie)
    const tokenMatch = apiText.match(/v2\.[0-9]+\.[a-zA-Z0-9._-]+/i);

    if (!tokenMatch || !tokenMatch[0]) {
      return res.status(404).send(`Brak tokena (HTTP ${apiRes.status}). Odpowiedź serwera: ${apiText.substring(0, 400)}`);
    }

    const freshToken = tokenMatch[0];
    const streamHost = "stream" + ".palneta.pl";
    let currentStreamUrl = `https://${streamHost}/${channelPath}/index.m3u8?token=${freshToken}`;

    let m3u8Res = await fetch(currentStreamUrl, {
      headers: { ...baseHeaders, "Cookie": formatCookieHeader(cookieJar) },
      redirect: "manual"
    });
    extractCookies(m3u8Res, cookieJar);

    if (m3u8Res.status === 301 || m3u8Res.status === 302) {
      const loc = m3u8Res.headers.get("location");
      if (loc) {
        currentStreamUrl = new URL(loc, currentStreamUrl).href;
        m3u8Res = await fetch(currentStreamUrl, {
          headers: { ...baseHeaders, "Cookie": formatCookieHeader(cookieJar) },
          redirect: "follow"
        });
        extractCookies(m3u8Res, cookieJar);
      }
    }

    if (!m3u8Res.ok) {
      return res.status(m3u8Res.status).send(`Błąd kanału ${channelPath} (kod: ${m3u8Res.status})`);
    }

    const m3u8Text = await m3u8Res.text();
    const finalCookieStr = formatCookieHeader(cookieJar);

    const rewrittenMain = m3u8Text.split("\n").map(line => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) return line;
      const fullUrl = new URL(trimmed, currentStreamUrl).href;
      return `${workerOrigin}?proxy=${encodeURIComponent(fullUrl)}&c=${encodeURIComponent(finalCookieStr)}`;
    }).join("\n");

    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.status(200).send(rewrittenMain);

  } catch (err) {
    return res.status(500).send("Błąd połączenia: " + err.message);
  }
}

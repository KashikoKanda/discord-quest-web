import { NextRequest, NextResponse } from "next/server";
import { QuestWorker } from "@/lib/questWorker";
import { assignProxy } from "@/lib/proxyPool";
import { getOrCreateProxy, releaseFactoryProxy } from "@/lib/proxyFactory";
import { getStickyProxy } from "@/lib/proxyHelper";
import { buildSuperProperties } from "@/lib/discord";
import { isGatewayReady, getSuperProperties, getUserAgent } from "@/lib/gateway";
import { isWebIdentity, webHeaders, userIdFromToken } from "@/lib/webIdentity";
import https from "node:https";
import { HttpsProxyAgent } from "https-proxy-agent";
import { tokenIdOf } from "@/lib/tokenCheck";

const DISCORD_API = "https://discord.com/api/v10";

/**
 * KHOÁ QUỐC GIA THEO TOKEN.
 *
 * Bằng chứng log 4/12/2026 (token t_NzMyMjI3OD): bốn lần enroll THÀNH CÔNG qua
 * bốn nước khác nhau US → PL → TH → GB trong 118 giây, lần thứ năm sang ID thì
 * Discord trả 401 và token chết. Không có identity nào cứu được việc một phiên
 * nhảy nước mỗi 40 giây: đó đúng là mẫu phiên bị đánh cắp.
 *
 * Vì vậy mỗi token chỉ được dùng MỘT nước proxy trong một cửa sổ 45 phút. Muốn
 * đổi nước phải chờ hết cửa sổ (hoặc truyền force=true khi thật sự chấp nhận).
 */
const COUNTRY_LOCK_MS = 45 * 60 * 1000;
const countryLocks = new Map<string, { country: string; at: number }>();

/**
 * Parse Discord API error response thành message tiếng Việt có ý nghĩa
 * Phân biệt giữa: tài khoản không đủ điều kiện, quest không tồn tại, đã nhận, giới hạn vùng miền, v.v.
 */
function parseDiscordError(statusCode: number, body: string): { code: number; message: string } {
  let discordCode = 0;
  let discordMessage = "";
  try {
    const parsed = JSON.parse(body);
    discordCode = parsed.code || 0;
    discordMessage = parsed.message || "";
  } catch {}

  // 260008: Unknown Quest — quest không tồn tại hoặc tài khoản không thể thấy
  if (discordCode === 260008 || statusCode === 404) {
    return { code: 260008, message: "Quest không tồn tại hoặc tài khoản không đủ điều kiện để nhận quest này" };
  }

  // 40001: Unauthorized / tài khoản chưa xác minh
  if (discordCode === 40001 || statusCode === 401) {
    return { code: 40001, message: "Token không hợp lệ hoặc đã hết hạn" };
  }

  // 50001: Missing Access — tài khoản không có quyền
  if (discordCode === 50001) {
    return { code: 50001, message: "Tài khoản không có quyền nhận quest này" };
  }

  // 50000: Quest enrollment blocked — tài khoản bị chặn nhận quest
  if (discordCode === 50000) {
    if (discordMessage.toLowerCase().includes("enrollment")) {
      return { code: 50000, message: "Tài khoản bị chặn nhận quest — có thể do vi phạm điều khoản" };
    }
    return { code: 50000, message: `Lỗi Discord: ${discordMessage || "Lỗi không xác định"}` };
  }

  // 403: Forbidden — tài khoản không đủ điều kiện (tuổi, vùng miền, v.v.)
  if (statusCode === 403) {
    if (discordMessage.toLowerCase().includes("age") || discordMessage.toLowerCase().includes("age_gate")) {
      return { code: 403, message: "Tài khoản chưa đủ tuổi để nhận quest này" };
    }
    if (discordMessage.toLowerCase().includes("region") || discordMessage.toLowerCase().includes("country")) {
      return { code: 403, message: "Quest không khả dụng ở vùng miền của tài khoản" };
    }
    return { code: 403, message: "Tài khoản không đủ điều kiện nhận quest này" };
  }

  // 400: Bad Request — thiếu dữ liệu hoặc request không hợp lệ
  if (statusCode === 400) {
    return { code: 400, message: `Yêu cầu không hợp lệ: ${discordMessage || "thiếu dữ liệu"}` };
  }

  // 429: Rate limited
  if (statusCode === 429) {
    return { code: 429, message: "Quá nhiều yêu cầu, vui lòng thử lại sau" };
  }

  // Fallback — trả về lỗi gốc
  return { code: discordCode || statusCode, message: `${statusCode} ${discordMessage || body.slice(0, 150)}` };
}

/**
 * Helper: HTTPS request qua proxy dùng node:https + HttpsProxyAgent
 * Tự set Content-Length cho body — đảm bảo Discord không trả 404
 */
function proxiedRequest(
  url: string,
  options: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    timeout?: number;
  },
  agent: https.Agent
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const reqOptions: https.RequestOptions = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || 443,
      path: parsedUrl.pathname + parsedUrl.search,
      method: options.method,
      headers: {
        ...options.headers,
        ...(options.body ? { "Content-Length": Buffer.byteLength(options.body).toString() } : {}),
      },
      agent,
      timeout: options.timeout || 30000,
    };

    const req = https.request(reqOptions, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        resolve({
          statusCode: res.statusCode || 0,
          body: Buffer.concat(chunks).toString("utf-8"),
        });
      });
    });

    req.on("error", (err) => reject(err));
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Request timeout"));
    });

    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

/**
 * POST /api/quests/hidden-enroll
 *
 * Sử dụng ProxyPool manager:
 * - 1 token = 1 SID proxy / quốc gia
 * - Token có thể giữ nhiều SID cho các quốc gia khác nhau
 * - Proxy tự trả về kho sau 5 phút không dùng
 */
export async function POST(request: NextRequest) {

  // Owner chốt 27/11/2026: "chỉ cần khác IP là cho cút" — mọi lần enroll qua
  // proxy đều làm Discord revoke token ngay, thành công hay thất bại. Vì vậy
  // đường proxy này mặc định ĐÓNG; chỉ bật lại khi thật sự muốn chấp nhận mất
  // token bằng env ALLOW_REGION_PROXY=1.
  if (process.env.ALLOW_REGION_PROXY !== "1") {
    return NextResponse.json(
      {
        success: false,
        proxyDisabled: true,
        error:
          "Nhận quest ẩn qua proxy đã tắt: đổi IP làm Discord revoke token ngay. Quest ẩn giờ nhận từ chính IP nhà.",
      },
      { status: 410 },
    );
  }
  // Proxy CHỈ dùng cho đúng request enroll quest ẩn khoá vùng: mở proxy theo
  // nước quest, enroll một request, đóng ngay, KHÔNG ghim vào token. Phiên
  // trình duyệt ở IP nhà vẫn chạy song song (owner chốt: giữ IP gốc).
  try {
    const { token, questId, countryCode, tokenId: clientTokenId, isMobile, questData, identity: bodyIdentity, force } = await request.json();

    if (!token || !questId || !countryCode) {
      return NextResponse.json({ error: "Thiếu token, questId hoặc countryCode" }, { status: 400 });
    }

    const tokenId = tokenIdOf(token);

    // QUY TẮC CỨNG: proxy của quest ẩn CHỈ dùng cho đúng request enroll, không
    // ghim lại làm proxy của token. Token giữ nguyên proxy riêng của uid
    // (sticky 24h, mỗi UID một proxy); sau khi enroll xong là quay về proxy cũ.
    const wantCountry = String(countryCode).toUpperCase();

    // Chặn nhảy nước liên tục cho cùng một token.
    const lock = countryLocks.get(tokenId);
    if (lock && lock.country !== wantCountry && force !== true && Date.now() - lock.at < COUNTRY_LOCK_MS) {
      const mins = Math.max(1, Math.ceil((COUNTRY_LOCK_MS - (Date.now() - lock.at)) / 60000));
      console.log(`[HiddenEnroll] KHOÁ NƯỚC: token đang ${lock.country}, xin ${wantCountry}, còn ${mins} phút — từ chối`);
      return NextResponse.json({
        success: false,
        proxyError: "country_locked",
        lockedCountry: lock.country,
        lockedMinutesLeft: mins,
        error: `Token đang khoá nước ${lock.country}, còn ${mins} phút. Nhảy sang ${wantCountry} ngay sẽ làm Discord thu hồi token (đã xảy ra 4/12: US→PL→TH→GB→ID trong 2 phút 33 giây).`,
      }, { status: 409 });
    }
    if (!lock || lock.country !== wantCountry) {
      countryLocks.set(tokenId, { country: wantCountry, at: Date.now() });
      console.log(`[HiddenEnroll] Ghim nước ${wantCountry} cho token trong ${COUNTRY_LOCK_MS / 60000} phút`);
    }
    const sessionBefore = (getStickyProxy(tokenId)?.countryCode || "").toUpperCase();
    if (sessionBefore && wantCountry && sessionBefore !== wantCountry) {
      console.log(`[HiddenEnroll] Quest ${wantCountry}: chỉ dùng proxy ${wantCountry} cho request enroll, token vẫn ở ${sessionBefore}`);
    }

    QuestWorker.registerToken(tokenId, token);

    // ─── Block hidden quest enrollment while regular quest is running ───
    const workerState = QuestWorker.getState(tokenId);
    if (workerState && workerState.status === "running") {
      return NextResponse.json({
        success: false,
        error: "Đang làm quest — không thể nhận quest ẩn. Vui lòng dừng quest trước.",
      }, { status: 409 });
    }

    // 1. Proxy: TẠO RIÊNG cho uid ở đúng quốc gia của quest (ResiFactory).
    //    - Cùng uid + cùng quốc gia → dùng lại proxy đã tạo, không tạo thêm.
    //    - Mỗi uid một proxy riêng để tránh dính cờ spam.
    //    - Tạo thất bại mới rơi về pool tĩnh như cũ.
    let proxy: { host: string; port: number; user: string; pass: string; countryCode?: string | null } | null = null;
    let factoryError = "";
    const factory = await getOrCreateProxy(tokenId, countryCode).catch((e: unknown) => {
      factoryError = String((e as Error)?.message || e || "").slice(0, 160);
      return null;
    });
    if (factory) {
      proxy = factory.entry;
      console.log(`[HiddenEnroll] ProxyFactory → ${factory.country} ${proxy.host}:${proxy.port} | Token ${tokenId.slice(0, 12)} | Quest ${questId}`);
    } else {
      const assignResult = await assignProxy(tokenId, countryCode);
      if (assignResult.ok) {
        proxy = assignResult.assignment.proxy;
        console.log(`[HiddenEnroll] ProxyPool → ${proxy.countryCode} ${proxy.host}:${proxy.port} | Token ${tokenId.slice(0, 12)} | Quest ${questId}`);
      } else {
        // TUYỆT ĐỐI không dùng proxy nước khác cho quest này: gửi token từ proxy
        // sai nước là đúng mẫu Discord coi là đánh cắp phiên và thu hồi token.
        // Không tạo được proxy đúng nước thì báo lỗi rõ ràng kèm lý do thật.
        const reason = assignResult.reason;
        const wantCc = String(countryCode).toUpperCase();
        console.log(`[HiddenEnroll] KHÔNG có proxy ${wantCc} — không dùng proxy nước khác. Lý do: ${factoryError || reason}`);
        return NextResponse.json({
          success: false,
          proxyError: "no_proxy_country",
          error: `Không có proxy ${wantCc} để nhận quest này${factoryError ? ` — ${factoryError}` : ""}. Không dùng proxy nước khác vì sẽ làm revoke token.`,
        }, { status: 502 });
      }
    }
    const proxyUri = `http://${encodeURIComponent(proxy.user)}:${encodeURIComponent(proxy.pass)}@${proxy.host}:${proxy.port}`;

    const agent = new HttpsProxyAgent(proxyUri, { keepAlive: false });

    try {
    // 2. Warm-up: GET request qua proxy để thiết lập tunnel + kiểm tra ra được mạng
    let proxyOk = false;
    try {
      const warmupRes = await proxiedRequest("https://discord.com/api/v10/gateway", {
        method: "GET",
        headers: { "User-Agent": "Mozilla/5.0" },
        timeout: 15000,
      }, agent);
      // Discord gateway endpoint luôn trả 200 với JSON { url: "wss://..." }
      // Nếu trả được status code hợp lệ → proxy đã ra được mạng
      proxyOk = warmupRes.statusCode > 0 && warmupRes.statusCode < 500;
      console.log(`[HiddenEnroll] Warm-up check: ${warmupRes.statusCode} → proxy ${proxyOk ? "OK" : "FAIL"}`);
    } catch (warmupErr) {
      console.log("[HiddenEnroll] Warm-up failed — proxy không kết nối được:",
        warmupErr instanceof Error ? warmupErr.message : String(warmupErr));
    }

    // Proxy không ra được mạng thì DỪNG. Tuyệt đối không gửi token từ IP Render:
    // đó đúng là mẫu "cùng token, hai IP" làm Discord thu hồi phiên.
    if (!proxyOk) {
      console.log(`[HiddenEnroll] Proxy ${countryCode} không kết nối được — dừng, không gửi token từ IP server`);
      return NextResponse.json({
        success: false,
        proxyError: "proxy_unreachable",
        error: `Proxy ${String(countryCode).toUpperCase()} không kết nối được. Không gửi token từ IP server để tránh revoke.`,
      }, { status: 502 });
    }

    // 3. Build super-properties
    let superProps: string, userAgent: string, locale: string, timezone: string;
    if (tokenId && isGatewayReady(tokenId)) {
      superProps = getSuperProperties(tokenId);
      userAgent = getUserAgent(tokenId);
      locale = "en-US"; timezone = "Asia/Saigon";
    } else if (tokenId) {
      const built = await buildSuperProperties(tokenId);
      superProps = built.superProps; userAgent = built.fp.userAgent;
      locale = built.fp.locale; timezone = built.fp.timezone;
    } else {
      superProps = ""; userAgent = "Mozilla/5.0";
      locale = "en-US"; timezone = "Asia/Saigon";
    }

    // Identity phải là MỘT. Khối trên dựng header từ fingerprint Electron
    // (buildSuperProperties/getUserAgent) trong khi login + REST đã khai web
    // Chrome 157 kèm x-fingerprint/x-installation-id → cùng một token khai hai
    // loại client cách nhau vài giây, và Discord thu hồi ngay sau khi enroll
    // xong. Đây là lý do "login sạch mà nhận quest ẩn xong là revoked".
    const enrollIdentity: Record<string, string> = isWebIdentity()
      ? webHeaders(userIdFromToken(token), tokenId)
      : {};

    // IDENTITY 1:1 TỪ TRÌNH DUYỆT: dữ liệu thiết bị owner dán từ Console được
    // gửi kèm nên request qua proxy khai đúng UA / super-properties / fingerprint
    // / installation-id / locale / timezone / debug-options / accept-language y
    // hệt phiên đăng nhập. Chỉ IP đổi, danh tính không đổi.
    type IdentityPayload = {
      userAgent?: string;
      superProperties?: string;
      fingerprint?: string;
      installationId?: string;
      locale?: string;
      timezone?: string;
      debugOptions?: string;
      acceptLanguage?: string;
    };
    const id = (bodyIdentity || {}) as IdentityPayload;
    const idUA = id.userAgent || userAgent;
    const idSP = id.superProperties || superProps;
    const idLocale = id.locale || locale;
    const idTz = id.timezone || timezone;
    const uaIsMobile = /Android|iPhone|iPad|Mobile/i.test(idUA);
    const chUaMobile = uaIsMobile ? "?1" : "?0";
    const chUaPlatform = /Android/i.test(idUA) ? '"Android"' : /iPhone|iPad/i.test(idUA) ? '"iOS"' : '"Windows"';
    if (bodyIdentity) {
      console.log(`[HiddenEnroll] Identity từ trình duyệt: UA ${idUA.slice(0, 40)}… | locale ${idLocale} | tz ${idTz} | fp ${id.fingerprint ? "có" : "không"}`);
    }

    // 4. Enroll qua proxy
    const body = JSON.stringify({
      location: isMobile ? 12 : 11,
      is_targeted: false,
      metadata_sealed: null,
      traffic_metadata_raw: (questData?.traffic_metadata_raw as string) || null,
      traffic_metadata_sealed: (questData?.traffic_metadata_sealed as string) || null,
    });

    console.log(`[HiddenEnroll] Enrolling via proxy...`);
    const res = await proxiedRequest(`${DISCORD_API}/quests/${questId}/enroll`, {
      method: "POST",
      headers: {
        "Authorization": token.replace(/^Bot\s+/i, ""),
        "Content-Type": "application/json",
        "User-Agent": idUA,
        "x-super-properties": idSP,
        "x-debug-options": id.debugOptions || "bugReporterEnabled",
        "x-discord-locale": idLocale,
        "x-discord-timezone": idTz,
        "origin": "https://discord.com",
        "referer": "https://discord.com/channels/@me",
        "pragma": "no-cache",
        ...enrollIdentity,
        ...(id.fingerprint ? { "X-Fingerprint": id.fingerprint } : {}),
        ...(id.installationId ? { "X-Installation-Id": id.installationId } : {}),
        ...(id.acceptLanguage ? { "Accept-Language": id.acceptLanguage } : {}),
        "sec-ch-ua-mobile": chUaMobile,
        "sec-ch-ua-platform": chUaPlatform,
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "same-origin",
        "AndroidRequest": isMobile ? "true" : "false",
      },
      body,
      timeout: 30000,
    }, agent);

    console.log(`[HiddenEnroll] Response: ${res.statusCode} ${res.body.slice(0, 200)}`);

    if (res.statusCode >= 200 && res.statusCode < 300) {
      let enrollData: unknown = null;
      try { enrollData = JSON.parse(res.body); } catch {}
      return NextResponse.json({
        success: true,
        message: `Đã nhận quest qua proxy ${proxy.countryCode || countryCode}`,
        proxyInfo: { country: proxy.countryCode || countryCode, ip: proxy.host, port: proxy.port },
        enrollData,
      });
    }

    // Parse Discord error để trả về message có ý nghĩa
    const discordError = parseDiscordError(res.statusCode, res.body);
    console.log(`[HiddenEnroll] Discord error: ${discordError.code} — ${discordError.message}`);

    // KHÔNG retry trực tiếp từ IP Render khi gặp 401 (DISABLE_DIRECT_FALLBACK=1).
    // Log 23:30:36 cho thấy đúng nhánh này chạy: "[HiddenEnroll] 401 qua proxy,
    // thử lại trực tiếp..." rồi Discord thu hồi token vì request mang token đi
    // từ IP datacenter. 401 nghĩa là token đã bị từ chối, trả lỗi luôn.

    // Các lỗi khác — trả về lỗi Discord đã parse
    return NextResponse.json({
      success: false,
      discordCode: discordError.code,
      error: discordError.message,
    });
    } finally {
      // Đóng NGAY sau đúng một request enroll: huỷ socket và bỏ proxy khỏi cache
      // của factory để lần sau mở proxy mới, không giữ phiên nào cho token này.
      try { agent.destroy(); } catch {}
      try { releaseFactoryProxy(tokenId, countryCode); } catch {}
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[HiddenEnroll] Error:`, msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

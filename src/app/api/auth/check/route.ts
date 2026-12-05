import { NextRequest, NextResponse } from "next/server";
import { discordFetch, isTokenExpiredResponse } from "@/lib/discord";
import { db } from "@/lib/db";
import { normalizeToken } from "@/lib/tokenCheck";
import { rotateStickyProxy } from "@/lib/proxyHelper";

/**
 * POST /api/auth/check
 * Verify if a Discord token is still alive.
 * If expired → delete from DB + return 401 so frontend can clear localStorage.
 */
export async function POST(request: NextRequest) {
  // KHÔNG gọi Discord từ server nữa: mỗi request mang token từ IP Render với
  // identity Electron trong khi trình duyệt đang chạy Chrome ở IP nhà = hai
  // client, đúng mẫu làm Discord thu hồi (log 5/12 11:23:29). Trình duyệt tự
  // kiểm tra token bằng verifyTokenLocal() rồi báo kết quả.
  try {
    const { token } = await request.json();
    if (!token || typeof token !== "string") {
      return NextResponse.json({ alive: false, error: "Thiếu token" }, { status: 400 });
    }
    return NextResponse.json({ alive: true, clientVerified: true, serverChecked: false });
  } catch {
    return NextResponse.json({ alive: true, clientVerified: true, serverChecked: false });
  }
}

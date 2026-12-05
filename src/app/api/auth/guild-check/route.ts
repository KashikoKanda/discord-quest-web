import { NextRequest, NextResponse } from "next/server";

/**
 * ĐÃ CHUYỂN SANG TRÌNH DUYỆT.
 * Kiểm tra thành viên server phải chạy từ IP nhà (src/lib/guildCheck.ts).
 * Route này cố tình không gọi Discord để không bao giờ gửi token từ IP Render
 * với identity Electron — đó là nguyên nhân revoke khi vào Dashboard.
 */
export async function POST(_request: NextRequest) {
  return NextResponse.json(
    { success: false, clientOnly: true, error: "Kiểm tra thành viên chạy trong trình duyệt (mạng nhà)." },
    { status: 410 },
  );
}

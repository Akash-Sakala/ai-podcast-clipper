import { NextResponse } from "next/server";
import { isClientReport, noteClient } from "~/lib/clients";

/**
 * An open page says it is open (every 20 s, and when it comes to the front or goes to the
 * back) or that it is closing (sendBeacon on pagehide). See lib/clients.ts.
 */
export async function POST(request: Request) {
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return NextResponse.json({ error: "Expected JSON" }, { status: 400 });
  }
  if (!isClientReport(body))
    return NextResponse.json({ error: "Not a page report" }, { status: 400 });
  await noteClient(body);
  return new NextResponse(null, { status: 204 });
}

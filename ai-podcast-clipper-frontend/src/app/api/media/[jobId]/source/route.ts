import fs from "node:fs";
import fsp from "node:fs/promises";
import { Readable } from "node:stream";
import { sourceVideo } from "~/lib/editing";
import { isValidJobId } from "~/lib/paths";

/**
 * The video a job's clips were cut from, as it is on this laptop (the kept video, or the
 * job folder's input.mp4), with HTTP Range support: the light editor's preview plays a
 * new range from it before the clip renders. 404 when the video is not on this laptop.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ jobId: string }> },
) {
  const { jobId } = await params;
  if (!isValidJobId(jobId)) return new Response("Not found", { status: 404 });
  const file = sourceVideo({ id: jobId });
  if (!file) return new Response("Not found", { status: 404 });
  let size: number;
  try {
    size = (await fsp.stat(file)).size;
  } catch {
    return new Response("Not found", { status: 404 });
  }
  const headers: Record<string, string> = {
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-cache",
  };
  const match = /bytes=(\d*)-(\d*)/.exec(request.headers.get("range") ?? "");
  if (match && size > 0) {
    let start = match[1] ? parseInt(match[1], 10) : 0;
    let end = match[2] ? parseInt(match[2], 10) : size - 1;
    if (!match[1] && match[2]) {
      start = Math.max(size - parseInt(match[2], 10), 0);
      end = size - 1;
    }
    end = Math.min(end, size - 1);
    if (start > end || start >= size) {
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${size}` },
      });
    }
    const stream = Readable.toWeb(
      fs.createReadStream(file, { start, end }),
    ) as ReadableStream;
    return new Response(stream, {
      status: 206,
      headers: {
        ...headers,
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": String(end - start + 1),
      },
    });
  }
  const stream = Readable.toWeb(fs.createReadStream(file)) as ReadableStream;
  return new Response(stream, {
    status: 200,
    headers: { ...headers, "Content-Length": String(size) },
  });
}

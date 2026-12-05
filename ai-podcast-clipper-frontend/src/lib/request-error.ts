/**
 * What to say when a request to the app's own API fails and its answer carries no
 * sentence of its own (the routes answer `{ error: "..." }`; a crash or a refused
 * request may not), so a toast never shows a bare "Request failed (409)".
 */
export function statusSentence(status: number): string {
  if (status === 403)
    return "The app refused the request. Use it from its own window and try again.";
  if (status === 404)
    return "That video or clip isn't here any more. Reload the page.";
  if (status === 409)
    return "The video is busy with something else. Try again when it's done.";
  if (status === 413) return "The file is too big.";
  if (status >= 500)
    return "The app ran into an error. Try again, and restart the app if it keeps happening.";
  return `The app couldn't do that (error ${status}).`;
}

/** The Error for a failed response: the route's own sentence, else statusSentence. */
export async function responseError(response: Response): Promise<Error> {
  const body = (await response.json().catch(() => ({}))) as {
    error?: unknown;
  };
  return new Error(
    typeof body.error === "string" && body.error.trim()
      ? body.error
      : statusSentence(response.status),
  );
}

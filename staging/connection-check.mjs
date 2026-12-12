// Build integration smoke check: intentionally no bindings, credentials, or network calls.
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const headers = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" };
    if (request.method !== "GET" || url.pathname !== "/health") {
      return new Response("Not found", { status: 404, headers });
    }
    return Response.json({ok:true, service:"seiton-order-staging", scope:"build-connection-only"}, {headers});
  }
};

export async function publishRequest(token, method = "GET", path = "boxes", params, payload) {
  const headers = { Authorization: `Bearer ${token}` };
  const query = new URLSearchParams(params);
  let body;
  if (payload instanceof Blob) {
    headers["Content-Type"] = "application/octet-stream";
    body = payload;
  } else if (payload) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(payload);
  }
  const response = await fetch(`/api/publish/${path}?${query}`, { headers, method, body });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || "Publishing request failed. Try again.");
  if (data === null && response.status !== 204) throw new Error("The publisher returned an invalid response.");
  return data;
}

async function checksum(file, onProgress) {
  const { createSHA256 } = await import("hash-wasm");
  const hash = await createSHA256();
  const reader = file.stream().getReader();
  let bytes = 0;
  try {
    let chunk = await reader.read();
    while (!chunk.done) {
      hash.update(chunk.value);
      bytes += chunk.value.byteLength;
      onProgress("Checking SHA-256", bytes);
      chunk = await reader.read();
    }
  } finally {
    reader.releaseLock();
  }
  return hash.digest();
}

export async function uploadArchive(token, params, { provider, architecture, file }, onProgress) {
  const sha256 = await checksum(file, onProgress);
  const session = await publishRequest(token, "POST", "uploads", params, {
    provider, architecture, bytes: file.size, sha256,
  });
  if (session.state === "completed") return;
  const path = `uploads/${encodeURIComponent(session.id)}`;
  if (session.state !== "completing") {
    if (session.state !== "open" || !Number.isSafeInteger(session.partSize) || session.partSize <= 0) {
      throw new Error("The publisher returned an invalid upload session.");
    }
    const completed = new Map(session.parts.map(part => [part.partNumber, part.bytes]));
    const count = Math.ceil(file.size / session.partSize);
    onProgress("Uploading archive", 0);
    for (let index = 0; index < count; index++) {
      const start = index * session.partSize;
      const end = Math.min(file.size, start + session.partSize);
      if (completed.get(index + 1) !== end - start) {
        await publishRequest(token, "PUT", `${path}/parts/${index + 1}`, undefined, file.slice(start, end));
      }
      onProgress("Uploading archive", end);
    }
  }
  onProgress("Verifying uploaded archive", null);
  await publishRequest(token, "POST", `${path}/complete`);
}

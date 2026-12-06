function dataUriToUploadPart(dataUri, label = 'slip') {
  const match = /^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,(.+)$/i.exec(dataUri);
  if (!match) {
    return {
      payload: dataUri,
      filename: `${label}`,
      sizeMb: (Buffer.byteLength(dataUri) / (1024 * 1024)).toFixed(2),
    };
  }
  const mime = match[1] || 'application/octet-stream';
  const buffer = Buffer.from(match[2], 'base64');
  const ext = mime.includes('pdf') ? 'pdf' : (mime.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '');
  return {
    payload: new Blob([buffer], { type: mime }),
    filename: `${label}.${ext}`,
    sizeMb: (buffer.length / (1024 * 1024)).toFixed(2),
  };
}

async function uploadDataUriToCloudinary(dataUri, {
  label = 'slip',
  cloudName = process.env.CLOUDINARY_CLOUD_NAME || 'jbxm7dax',
  uploadPreset = process.env.CLOUDINARY_UPLOAD_PRESET || 'ali_slip',
  timeoutMs = 30_000,
  maxAttempts = 2,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof dataUri !== 'string' || !dataUri.startsWith('data:')) {
    return dataUri;
  }
  const { payload, filename, sizeMb } = dataUriToUploadPart(dataUri, label);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const formData = new FormData();
      if (typeof payload === 'string') formData.append('file', payload);
      else formData.append('file', payload, filename);
      formData.append('upload_preset', uploadPreset);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(`https://api.cloudinary.com/v1_1/${cloudName}/auto/upload`, {
          method: 'POST',
          body: formData,
          signal: controller.signal,
        });
        if (res.ok) {
          const body = await res.json();
          if (body?.secure_url) return body.secure_url;
        } else {
          const errText = await res.text().catch(() => '');
          console.warn(`⚠️ Cloudinary upload failed for ${label} (${sizeMb} MB, attempt ${attempt}, status ${res.status}): ${errText.slice(0, 200)}`);
          if (res.status === 400 && /file size too large/i.test(errText)) {
            return null;
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      console.warn(`⚠️ Cloudinary network error for ${label} (${sizeMb} MB, attempt ${attempt}): ${err?.message || err}`);
    }
    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
  return null;
}

module.exports = {
  dataUriToUploadPart,
  uploadDataUriToCloudinary,
};

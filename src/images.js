export const MAX_IMAGE_INPUT_BYTES = 25 * 1024 * 1024;
export const MAX_IMAGE_EDGE = 2048;

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), type, quality);
  });
}

async function decodeWithImg(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    if (typeof img.decode === "function") {
      await img.decode();
    } else {
      await new Promise((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("Image load failed."));
      });
    }
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) throw new Error("Empty image dimensions.");
    return { source: img, width, height, close() {} };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function decodeImage(file) {
  if (typeof globalThis.createImageBitmap === "function") {
    try {
      const bitmap = await globalThis.createImageBitmap(file);
      if (!bitmap.width || !bitmap.height) {
        bitmap.close?.();
        throw new Error("Empty bitmap dimensions.");
      }
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close() {
          bitmap.close?.();
        },
      };
    } catch {
      // Fall back to <img> + decode() when createImageBitmap fails or isn't supported for this format.
    }
  }
  return decodeWithImg(file);
}

async function looksLikeSvg(file) {
  if (typeof file?.slice !== "function" || typeof file?.text !== "function")
    return false;
  try {
    const head = await file.slice(0, 512).text();
    const trimmed = head.trimStart().toLowerCase();
    return (
      trimmed.startsWith("<svg") ||
      (trimmed.startsWith("<?xml") && trimmed.includes("<svg"))
    );
  } catch {
    return false;
  }
}

export async function prepareImage(file) {
  if (!file) throw new Error("Only images can be attached.");
  const rawType = typeof file.type === "string" ? file.type.toLowerCase() : "";
  if (!rawType.startsWith("image/") || rawType === "image/svg+xml") {
    throw new Error("Only images can be attached.");
  }
  if (typeof file.size === "number" && file.size > MAX_IMAGE_INPUT_BYTES) {
    throw new Error("Images must be 25 MB or smaller.");
  }
  if (await looksLikeSvg(file)) {
    throw new Error("Only images can be attached.");
  }

  let decoded;
  try {
    decoded = await decodeImage(file);
  } catch {
    throw new Error("This image could not be read.");
  }

  try {
    const longEdge = Math.max(decoded.width, decoded.height);
    const scale = longEdge > MAX_IMAGE_EDGE ? MAX_IMAGE_EDGE / longEdge : 1;
    const width = Math.max(1, Math.round(decoded.width * scale));
    const height = Math.max(1, Math.round(decoded.height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("This image could not be read.");
    ctx.drawImage(decoded.source, 0, 0, width, height);

    let blob = await canvasToBlob(canvas, "image/webp", 0.85);
    if (!blob || blob.type !== "image/webp") {
      // Fill white before JPEG fallback so transparent PNGs don't get black backgrounds.
      ctx.save();
      ctx.globalCompositeOperation = "destination-over";
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, width, height);
      ctx.restore();
      blob = await canvasToBlob(canvas, "image/jpeg", 0.85);
    }
    if (
      !blob ||
      (blob.type !== "image/webp" && blob.type !== "image/jpeg")
    ) {
      throw new Error("This image could not be read.");
    }

    const rawName =
      typeof file.name === "string" && file.name.trim()
        ? file.name.trim()
        : "pasted-image";
    const name = rawName.slice(0, 120);

    return {
      blob,
      type: blob.type,
      width,
      height,
      size: blob.size,
      name,
    };
  } finally {
    decoded.close();
  }
}

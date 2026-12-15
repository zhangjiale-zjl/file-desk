export const IMAGE_TYPES = Object.freeze({
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp',
  'image/gif': 'gif', 'image/bmp': 'bmp', 'image/avif': 'avif',
});
export const supportsImage = mime => Object.hasOwn(IMAGE_TYPES, mime);

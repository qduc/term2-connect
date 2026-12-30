// Preserve the original signed transcript for direct and paired clients.
// Fallback proofs cannot be replayed as a direct (or a different) attachment.
export function fields(path, action, name, id, nonce, ...data) {
  const purpose = path === 'direct' ? action : action + '-' + path + '-v1';
  return [purpose, name, id, nonce, ...data];
}

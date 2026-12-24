// Request body reading shared by the proxy and the database gateway.

/**
 * Read a request body of at most `max` bytes.
 * @returns {Promise<Buffer | 'too_large' | 'aborted'>} never rejects: a client
 *   that goes away in the middle of an upload must not take the server down.
 */
export function readBody(req, max) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      // keep draining (without storing) so the client can still read the 413
      if (size > max) { chunks.length = 0; resolve('too_large'); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => resolve('aborted'));
    req.on('close', () => resolve('aborted'));
  });
}

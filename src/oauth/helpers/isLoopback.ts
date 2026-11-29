/**
 * Checks if provided uri is a loopback interface
 * @param uri uri to check
 * @returns 'true' if uri is valid, 'false' if uri is invalid
 */
export function isLoopback(uri: string): boolean {
  try {
    const url = new URL(uri);
    const hostname = url.hostname
      .toLowerCase()
      // removes brackets around ipv6 loopback uri ([::1])
      .replace(/^\[|\]$/g, '');
    const protocol = url.protocol;

    return (
      (protocol === 'https:' || protocol === 'http:') &&
      (hostname === 'localhost' ||
        hostname === '127.0.0.1' ||
        hostname === '::1')
    );
  } catch {
    return false;
  }
};

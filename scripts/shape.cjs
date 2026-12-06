/**
 * shape — what a parser says about an answer it cannot read: the type, never
 * the content. An answer from a gateway can echo what it was sent, and a
 * credential must not reach a message that way.
 */

/** `null`, `array` or the typeof of `value`. */
function shapeOf(value) {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

module.exports = { shapeOf };

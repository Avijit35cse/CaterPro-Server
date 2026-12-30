export const MAX_EMAIL_ADDRESS_LENGTH = 254;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function hasControlCharacters(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Validates a single bare email address without control characters or whitespace. */
export function isValidEmailAddress(value: string): boolean {
  if (
    value.length === 0 ||
    value.length > MAX_EMAIL_ADDRESS_LENGTH ||
    value !== value.trim() ||
    hasControlCharacters(value) ||
    !EMAIL_PATTERN.test(value)
  ) {
    return false;
  }

  const atIndex = value.indexOf("@");
  if (atIndex <= 0 || atIndex !== value.lastIndexOf("@")) {
    return false;
  }

  const localPart = value.slice(0, atIndex);
  const domainPart = value.slice(atIndex + 1);

  return (
    localPart.length <= 64 &&
    domainPart.length > 0 &&
    !domainPart.startsWith(".") &&
    !domainPart.endsWith(".") &&
    !domainPart.includes("..")
  );
}

export function normalizeEmailAddress(value: string): string | null {
  const trimmed = value.trim();
  return isValidEmailAddress(trimmed) ? trimmed : null;
}

export interface RequestLogContext {
  requestId: string;
  method: string;
  path: string;
}

export type RequestLogMetadata = Readonly<
  Record<string, string | number | boolean>
>;

export function logRequestError(
  context: RequestLogContext,
  message: string,
  metadata?: RequestLogMetadata,
): void {
  const timestamp = new Date().toISOString();
  const metadataSuffix =
    metadata && Object.keys(metadata).length > 0
      ? ` ${JSON.stringify(metadata)}`
      : "";

  console.error(
    `[${timestamp}] ${context.requestId} ${context.method} ${context.path}: ${message}${metadataSuffix}`,
  );
}

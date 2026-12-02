// A connector (Nango) failure with the status and code a route answers with.
export class ConnectorError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

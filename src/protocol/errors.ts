export class ProtocolError extends Error {
  constructor(readonly issue: string, readonly offset: number, message: string) {
    super(message + ' @' + offset);
    this.name = 'ProtocolError';
  }
}

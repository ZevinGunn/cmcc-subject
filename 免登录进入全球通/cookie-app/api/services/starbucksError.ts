export class StarbucksError extends Error {
  constructor(message: string, readonly status = 400, readonly code = 'STARBUCKS_ERROR') { super(message) }
}

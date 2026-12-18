export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export const bad = (msg: string) => new ApiError(400, msg);
export const notFound = (msg = 'Not found') => new ApiError(404, msg);
export const unauthorized = () => new ApiError(401, 'Please sign in');
export const tooMany = () => new ApiError(429, 'Too many attempts, please wait and try again');

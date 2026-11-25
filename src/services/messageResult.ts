/** 工作台客户端将消息失败转换为可本地化的错误，保留后台返回的业务错误码。 */
import type { Result } from '../types/core.ts';
import { AppError } from './libraryModel.ts';

/** 解包一次后台响应；传输中断时提示核对结果，不重发有副作用的请求。 */
export async function unwrap<T>(pending: Promise<Result<T>>): Promise<T> {
  let result: Result<T>;
  try { result = await pending; } catch { throw new Error('The connection was interrupted. Refresh to check the result before trying again.'); }
  if (!result.ok) throw new AppError(result.code, result.message);
  return result.value;
}

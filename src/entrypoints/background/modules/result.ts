/** 后台消息统一将异常转为可由页面处理的 Result。 */
import { AppError } from '../../../services/libraryModel.ts';
import type { Result } from '../../../types/core.ts';

/** 保留业务错误；其他异常只返回通用错误文案。 */
export async function result<T>(run: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return error instanceof AppError
      ? { ok: false, code: error.code, message: error.message }
      : { ok: false, code: 'BROWSER_OPERATION_FAILED', message: 'The browser could not complete this action. Refresh and try again.' };
  }
}

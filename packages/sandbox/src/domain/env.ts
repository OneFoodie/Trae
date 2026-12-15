const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** 校验统一环境变量注入接口的键值，避免注入非法键或控制字符。 */
export function validateEnvEntry(key: string, value: string): void {
  if (!ENV_KEY.test(key)) {
    throw new Error(`非法环境变量名: ${key}`);
  }
  if (typeof value !== 'string') {
    throw new TypeError('环境变量值必须是字符串');
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`环境变量 ${key} 的值包含非法控制字符`);
  }
}

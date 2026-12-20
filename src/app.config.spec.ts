import { appEnvironmentSchema } from './app.config.js';

describe('server port', () => {
  const port = appEnvironmentSchema.shape.PORT;

  it('defaults to 3000 and accepts decimal TCP ports including automatic allocation', () => {
    expect(port.parse(undefined)).toBe(3000);
    expect(port.parse('0')).toBe(0);
    expect(port.parse(' 4321 ')).toBe(4321);
    expect(port.parse('65535')).toBe(65535);
  });

  it.each(['', ' ', '-1', '3.5', '1e3', '0x10', '65536', 'unknown'])(
    'rejects invalid PORT %j',
    (value) => {
      expect(port.safeParse(value).success).toBe(false);
    },
  );
});

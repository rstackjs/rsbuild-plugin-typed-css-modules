import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, test } from '@rstest/playwright';
import loader, { wrapQuotes, writeFileAtomic } from '../src/loader';

test('should wrap key correctly', () => {
  // do not need wrap
  expect(wrapQuotes('foo')).toBe('foo');
  expect(wrapQuotes('f1o')).toBe('f1o');
  expect(wrapQuotes('Foo')).toBe('Foo');
  expect(wrapQuotes('$foo')).toBe('$foo');
  expect(wrapQuotes('_foo')).toBe('_foo');
  expect(wrapQuotes('foo1')).toBe('foo1');
  expect(wrapQuotes('fooBar')).toBe('fooBar');

  // need wrap
  expect(wrapQuotes('#foo')).toBe(`'#foo'`);
  expect(wrapQuotes('1foo')).toBe(`'1foo'`);
  expect(wrapQuotes('-bar')).toBe(`'-bar'`);
  expect(wrapQuotes('foo-bar')).toBe(`'foo-bar'`);
  expect(wrapQuotes('foo~bar')).toBe(`'foo~bar'`);
});

test('should publish declaration atomically without exposing empty reads', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'typed-css-modules-'));
  const resourcePath = path.join(dir, 'card.module.scss');
  const declarationPath = `${resourcePath}.d.ts`;

  const emit = (className: string) =>
    new Promise<void>((resolve, reject) => {
      loader.call(
        {
          resourcePath,
          resourceQuery: '',
          resourceFragment: '',
          async: () => (err?: Error | null) => (err ? reject(err) : resolve()),
          getOptions: () => ({ mode: 'emit', modules: true }),
        } as never,
        `exports.locals = {"${className}":"ok"};`,
      );
    });

  try {
    await emit('key0');
    const template = fs.readFileSync(declarationPath, 'utf-8');
    expect(template).toContain('key0: string;');
    expect(template).toContain('export default cssExports;');

    const stop = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(
      `
      const fs = require('node:fs');
      const { parentPort, workerData } = require('node:worker_threads');
      const { file, stop, template } = workerData;
      const transientWinErrors = new Set(['EPERM', 'EACCES', 'EBUSY']);
      const stats = { reads: 0, empty: 0, partial: 0 };
      let ready = false;
      do {
        let text;
        try {
          text = fs.readFileSync(file, 'utf-8');
        } catch (err) {
          if (process.platform === 'win32' && transientWinErrors.has(err?.code)) {
            continue;
          }
          throw err;
        }
        stats.reads++;
        if (text.length === 0) {
          stats.empty++;
        } else if (text.replace(/\\bkey\\d+\\b/g, 'key0') !== template) {
          stats.partial++;
        }
        if (!ready) {
          ready = true;
          parentPort.postMessage('ready');
        }
      } while (!Atomics.load(stop, 0));
      parentPort.postMessage(stats);
      `,
      {
        eval: true,
        workerData: { file: declarationPath, stop, template },
      },
    );

    await once(worker, 'message');
    const done = once(worker, 'message');
    try {
      for (let i = 1; i <= 150; i++) {
        await emit(`key${i}`);
      }
    } finally {
      Atomics.store(stop, 0, 1);
    }

    const [stats] = (await done) as [
      { reads: number; empty: number; partial: number },
    ];
    expect(stats.reads).toBeGreaterThan(0);
    expect(stats.empty).toBe(0);
    expect(stats.partial).toBe(0);
    expect(fs.readFileSync(declarationPath, 'utf-8')).toContain(
      'key150: string;',
    );
    expect(fs.readdirSync(dir)).toEqual(['card.module.scss.d.ts']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('should clean up temporary file when atomic rename fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'typed-css-modules-err-'));
  // Create a directory at the target path so rename fails cross-platform.
  const targetDir = path.join(dir, 'occupied.module.css.d.ts');
  fs.mkdirSync(targetDir);

  try {
    await expect(
      writeFileAtomic(targetDir, 'export default {};\n'),
    ).rejects.toThrow();
    expect(fs.readdirSync(dir)).toEqual(['occupied.module.css.d.ts']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

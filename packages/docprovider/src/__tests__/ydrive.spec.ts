// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { YFile } from '@jupyter/ydoc';
import { Contents, ServerConnection, User } from '@jupyterlab/services';
import { nullTranslator } from '@jupyterlab/translation';
import { PromiseDelegate } from '@lumino/coreutils';
import { RtcContentProvider } from '../ydrive';

describe('RtcContentProvider', () => {
  it.each([false, true])(
    'keeps the original provider active until the replacement commits (load failed: %s)',
    async failed => {
      const pending = new PromiseDelegate<void>();
      const makeProvider = (ready: Promise<void>) => ({
        ready,
        format: 'text',
        contentType: 'file',
        isDisposed: false,
        dispose: jest.fn(),
        save: jest.fn().mockResolvedValue(undefined),
        reconnect: jest.fn(),
        connectToForkDoc: jest.fn()
      });
      const oldProvider = makeProvider(Promise.resolve());
      const newProvider = makeProvider(pending.promise);
      const get = jest.fn().mockResolvedValue({ path: 'a.txt' });
      const rtc = new RtcContentProvider({
        user: {} as User.IManager,
        trans: nullTranslator.load('jupyter-collaboration'),
        globalAwareness: null,
        serverSettings: ServerConnection.makeSettings(),
        currentDrive: { get } as unknown as Contents.IDrive,
        providerFactory: {
          create: jest
            .fn()
            .mockReturnValueOnce(oldProvider)
            .mockReturnValueOnce(newProvider)
        }
      });
      rtc.sharedModelFactory.registerDocumentFactory('file', () => new YFile());
      const options = {
        path: 'a.txt',
        format: 'text',
        contentType: 'file',
        collaborative: true
      } as const;
      const key = 'text:file:a.txt';
      const request = { type: 'file', format: 'text' } as const;
      const oldModel = rtc.sharedModelFactory.createNew(options)!;
      const newModel = rtc.sharedModelFactory.createNew(options)!;
      const loading = rtc.get(options.path, { ...request, content: true });

      expect(rtc.providers.get(key)).toBe(oldProvider);
      await rtc.save(options.path, request);
      expect(oldProvider.save).toHaveBeenCalledTimes(1);
      expect(newProvider.save).not.toHaveBeenCalled();

      if (failed) {
        pending.reject(new Error('Could not load the new room'));
        await expect(loading).rejects.toThrow('Could not load the new room');
        newModel.dispose();
        expect(rtc.providers.get(key)).toBe(oldProvider);
        expect(oldProvider.dispose).not.toHaveBeenCalled();
        expect(newProvider.dispose).toHaveBeenCalledTimes(1);
        oldModel.dispose();
      } else {
        pending.resolve();
        await expect(loading).resolves.toMatchObject({ path: options.path });
        oldModel.dispose();
        expect(rtc.providers.get(key)).toBe(newProvider);
        expect(oldProvider.dispose).toHaveBeenCalledTimes(1);
        expect(newProvider.dispose).not.toHaveBeenCalled();
        await rtc.save(options.path, request);
        expect(newProvider.save).toHaveBeenCalledTimes(1);
        newModel.dispose();
      }
      expect(rtc.providers.has(key)).toBe(false);
    }
  );
});

// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { IChangedArgs, PageConfig } from '@jupyterlab/coreutils';
import { IDocumentManager } from '@jupyterlab/docmanager';
import { ISettingRegistry } from '@jupyterlab/settingregistry';
import { TranslationBundle } from '@jupyterlab/translation';
import {
  Contents,
  IContentProvider,
  SharedDocumentFactory,
  ServerConnection,
  User
} from '@jupyterlab/services';
import { Signal, ISignal } from '@lumino/signaling';

import {
  DocumentChange,
  ISharedDocument,
  StateChange,
  YDocument
} from '@jupyter/ydoc';

import {
  IDocumentProvider,
  ISharedModelFactory
} from '@jupyter/collaborative-drive';
import { IDocumentProviderFactory } from './tokens';
import { Awareness } from 'y-protocols/awareness';

const DISABLE_RTC =
  PageConfig.getOption('disableRTC') === 'true' ? true : false;

export interface IForkProvider {
  connectToForkDoc: (forkRoomId: string, sessionId: string) => Promise<void>;
  reconnect: () => Promise<void>;
  contentType: string;
  format: string;
  save?: () => Promise<void>;
}

namespace RtcContentProvider {
  export interface IOptions {
    user: User.IManager;
    trans: TranslationBundle;
    globalAwareness: Awareness | null;
    serverSettings: ServerConnection.ISettings;
    documentManager?: IDocumentManager | null;
    currentDrive: Contents.IDrive;
    fileChanged?: ISignal<Contents.IDrive, Contents.IChangedArgs>;
    providerFactory: IDocumentProviderFactory;
    /**
     * @deprecated Pass `documentManager` instead. Used as a fallback when
     * `documentManager` is not provided. Will be removed in a future major
     * release.
     * @see {@link IOptions.documentManager}
     */
    docmanagerSettings?: ISettingRegistry.ISettings | null;
  }
}

export class RtcContentProvider implements IContentProvider {
  constructor(options: RtcContentProvider.IOptions) {
    this._user = options.user;
    this._trans = options.trans;
    this._globalAwareness = options.globalAwareness;
    this._serverSettings = options.serverSettings;
    this._currentDrive = options.currentDrive;
    this.sharedModelFactory = new SharedModelFactory(this._onCreate);
    this._providers = new Map<string, IDocumentProvider & IForkProvider>();
    this._documentManager = options.documentManager ?? null;
    this._docmanagerSettings = options.docmanagerSettings ?? null;
    this._driveFileChanged = options.fileChanged;
    this._providerFactory = options.providerFactory;
  }

  /**
   * SharedModel factory for the content provider.
   */
  readonly sharedModelFactory: ISharedModelFactory;

  get providers(): Map<string, IDocumentProvider> {
    return this._providers;
  }

  /**
   * Get a file or directory.
   *
   * @param localPath: The path to the file.
   *
   * @param options: The options used to fetch the file.
   *
   * @returns A promise which resolves with the file content.
   */
  async get(
    localPath: string,
    options?: Contents.IFetchOptions
  ): Promise<Contents.IModel> {
    if (options && options.format && options.type) {
      const key = `${options.format}:${options.type}:${localPath}`;
      // A fresh context for the same path must wait for its own room.
      const providers = this._providersByKey.get(key);
      const provider =
        options.content === false
          ? this._providers.get(key)
          : providers?.[providers.length - 1];

      if (provider) {
        // The default jupyter-server REST content provider would ask
        // for content here; this would trigger any encoding errors
        // leading to fast-rejection. However we do not ask for
        // content as it is synced over a websocket instead,
        // this means that the errors do not propagate.
        // Instead we handle it by ensuring that the `ready` promise
        // rejection (due to websocket closure ahead of sync) propagates.

        // If the document doesn't exist, `super.get` will reject with an
        // error and the provider will never be resolved.
        // Use `Promise.all` to reject as soon as possible. The Context will
        // show a dialog to the user.
        const [model] = await Promise.all([
          // Not calling get() with options.contentProviderId otherwise it's an infinite loop
          this._currentDrive.get(localPath, {
            ...options,
            content: false,
            contentProviderId: undefined
          }),
          provider.ready
        ]);
        // The server doesn't return a model with a format when content is false,
        // so set it back.
        return { ...model, format: options.format };
      }
    }

    // Not calling get() with options.contentProviderId otherwise it's an infinite loop
    return this._currentDrive.get(localPath, {
      ...options,
      contentProviderId: undefined
    });
  }

  /**
   * Save a file.
   *
   * @param localPath - The desired file path.
   *
   * @param options - Optional overrides to the model.
   *
   * @returns A promise which resolves with the file content model when the
   *   file is saved.
   */
  async save(
    localPath: string,
    options: Partial<Contents.IModel> & Contents.IContentProvisionOptions = {}
  ): Promise<Contents.IModel> {
    // Check that there is a provider - it won't e.g. if the document model is not collaborative.
    if (options.format && options.type) {
      const key = `${options.format}:${options.type}:${localPath}`;
      const provider = this._providers.get(key);

      if (provider) {
        if (provider.save) {
          await provider.save();
        }

        const fetchOptions: Contents.IFetchOptions = {
          type: options.type,
          format: options.format,
          content: false
        };
        return this.get(localPath, fetchOptions);
      } else {
        console.warn(
          `Could not find a provider for ${localPath}, falling back to REST API save`
        );
      }
    }

    return this._currentDrive.save(localPath, {
      ...options,
      contentProviderId: undefined
    });
  }

  /**
   * A signal emitted when a file operation takes place.
   */
  get fileChanged(): ISignal<this, Contents.IChangedArgs> {
    return this._providerFileChanged;
  }

  private _addProvider(
    key: string,
    provider: IDocumentProvider & IForkProvider
  ): void {
    const providers = this._providersByKey.get(key);
    if (providers) {
      providers.push(provider);
      return;
    }
    this._providersByKey.set(key, [provider]);
    this._providers.set(key, provider);
  }

  private _removeProvider(
    key: string,
    provider: IDocumentProvider & IForkProvider
  ): void {
    const providers = this._providersByKey.get(key);
    const index = providers?.indexOf(provider) ?? -1;
    if (!providers || index === -1) {
      return;
    }
    providers.splice(index, 1);
    if (providers.length) {
      this._providers.set(key, providers[0]);
    } else {
      this._providersByKey.delete(key);
      this._providers.delete(key);
    }
  }

  private _onCreate = (
    options: Contents.ISharedFactoryOptions,
    sharedModel: YDocument<DocumentChange>
  ) => {
    if (typeof options.format !== 'string') {
      return;
    }
    // Set initial autosave value, used to determine backend autosave (default: true)
    const getAutosave = (): boolean => {
      if (this._documentManager) {
        return this._documentManager.autosave ?? true;
      }
      return (
        (this._docmanagerSettings?.composite?.['autosave'] as boolean) ?? true
      );
    };

    sharedModel.awareness.setLocalStateField('autosave', getAutosave());

    if (this._documentManager) {
      // Watch for autosave changes on the document manager.
      const handleStateChanged = (
        _: IDocumentManager,
        args: IChangedArgs<any>
      ) => {
        if (args.name === 'autosave') {
          sharedModel.awareness.setLocalStateField('autosave', getAutosave());
        }
      };
      this._documentManager.stateChanged.connect(handleStateChanged);
      sharedModel.disposed.connect(() => {
        this._documentManager?.stateChanged.disconnect(handleStateChanged);
      });
    } else if (this._docmanagerSettings) {
      // Fall back to watching the deprecated docmanager settings.
      const handleSettingsChanged = () => {
        sharedModel.awareness.setLocalStateField('autosave', getAutosave());
      };
      this._docmanagerSettings.changed.connect(handleSettingsChanged);
      sharedModel.disposed.connect(() => {
        this._docmanagerSettings?.changed.disconnect(handleSettingsChanged);
      });
    }

    try {
      const providerOptions = {
        path: options.path,
        format: options.format,
        contentType: options.contentType,
        model: sharedModel,
        user: this._user,
        translator: this._trans,
        serverSettings: this._serverSettings,
        drive: this._currentDrive
      };

      const provider = this._providerFactory.create(providerOptions);

      // Add the document path in the list of opened ones for this user.
      const state = this._globalAwareness?.getLocalState() || {};
      const documents: string[] = state.documents || [];
      if (!documents.includes(options.path)) {
        documents.push(options.path);
        this._globalAwareness?.setLocalStateField('documents', documents);
      }

      let path = options.path;
      let key = `${options.format}:${options.contentType}:${path}`;
      this._addProvider(key, provider);

      const handlePathChange = (
        pathChange: StateChange<string | undefined>
      ): boolean => {
        const oldPath = pathChange.oldValue;
        const newPath = pathChange.newValue;
        if (!oldPath || !newPath) {
          // This is expected when shared model initializes and the path is first populated
          console.debug('New or old path not given', pathChange);
          return false;
        }

        // A rename can be reported by both the drive and the shared model.
        // Do not process the second notification again.
        if (oldPath !== path && newPath === path) {
          return false;
        }

        const oldKey = `${options.format}:${options.contentType}:${oldPath}`;
        if (oldKey !== key) {
          console.error(
            'The computed old provider key is different from the current key'
          );
          return false;
        }
        const newKey = `${options.format}:${options.contentType}:${newPath}`;

        // Check if the provider is still registered (it may have been disposed if document was closed)
        if (!this._providersByKey.get(oldKey)?.includes(provider)) {
          console.warn(
            `Could not find a provider to update after rename ${oldKey}, ${newKey}`
          );
          return false;
        }

        // Re-register the provider under the new key
        this._addProvider(newKey, provider);
        this._removeProvider(oldKey, provider);

        // Update the provider key so that it can be disposed correctly when shared document closes
        key = newKey;
        path = newPath;

        // Update the documents field
        const state = this._globalAwareness?.getLocalState() || {};
        const documents: string[] = state.documents || [];
        const oldPathIndex = documents.indexOf(oldPath);
        if (oldPathIndex !== -1) {
          if (!this._providers.has(oldKey)) {
            documents.splice(oldPathIndex, 1);
          }
          if (!documents.includes(newPath)) {
            documents.push(newPath);
          }
          this._globalAwareness?.setLocalStateField('documents', documents);
        }

        // Notify the ContentsManager/DocumentContext regardless of whether
        // the rename was first reported by the drive or the shared model.
        // Emitting this also feeds back into the drive signal, but the path
        // check above makes that notification idempotent.
        this._providerFileChanged.emit({
          type: 'rename',
          oldValue: { path: oldPath },
          newValue: { path: newPath }
        });
        return true;
      };

      // The information about file being renamed can come from two places:
      // - from the sharedModel via changed signal with documentChange
      // - from the fileChanged signal of the drive
      // Neither method is foolproof:
      // - the shared model approach can be delayed as the change needs to be
      //   reflected by the server and come back, in which case we get a race condition
      // - the fileChanged signal is emitted with a larger delay for renames of collaborators
      // Thus we need both.
      const handleFileChangedSignal = (
        _: Contents.IDrive,
        change: Contents.IChangedArgs
      ) => {
        if (change.type !== 'rename') {
          return;
        }
        const oldPath = change.oldValue?.path;
        const newPath = change.newValue?.path;
        if (oldPath !== path) {
          return;
        }
        handlePathChange({
          oldValue: oldPath,
          newValue: newPath,
          name: 'path'
        });
      };

      this._driveFileChanged?.connect(handleFileChangedSignal);

      sharedModel.changed.connect(async (_, change) => {
        if (!change.stateChange) {
          return;
        }

        const pathChanges = change.stateChange.filter(
          change => change.name === 'path'
        );
        for (const pathChange of pathChanges) {
          handlePathChange(pathChange);
        }

        const hashChanges = change.stateChange.filter(
          change => change.name === 'hash'
        );
        if (hashChanges.length === 0 || this._providers.get(key) !== provider) {
          return;
        }
        if (hashChanges.length > 1) {
          console.error(
            'Unexpected multiple changes to hash value in a single transaction'
          );
        }
        const hashChange = hashChanges[0];

        // A change in hash signifies that a save occurred on the server-side
        // (e.g. a collaborator performed the save) - we want to notify the
        // observers about this change so that they can store the new hash value.
        // Use the path tracked by the provider. During a rename transaction,
        // the state accessor may still expose the old path even though the
        // path state change above has already been processed.
        const model = await this.get(path, { content: false });
        if (this._providers.get(key) !== provider) {
          return;
        }

        this._providerFileChanged.emit({
          type: 'save',
          newValue: { ...model, hash: hashChange.newValue },
          // we do not have the old model because it was discarded when server made the change,
          // we only have the old hash here (which may be empty if the file was newly created!)
          oldValue: { hash: hashChange.oldValue }
        });
      });

      sharedModel.disposed.connect(() => {
        this._removeProvider(key, provider);
        provider.dispose();

        // Remove the document path from the list of opened ones for this user.
        const state = this._globalAwareness?.getLocalState() || {};
        const documents: string[] = state.documents || [];
        const index = documents.indexOf(path);
        if (index > -1 && !this._providers.has(key)) {
          documents.splice(index, 1);
        }
        this._globalAwareness?.setLocalStateField('documents', documents);

        // Disconnect signal
        this._driveFileChanged?.disconnect(handleFileChangedSignal);
      });
    } catch (error) {
      // Falling back to the contents API if opening the websocket failed
      //  This may happen if the shared document is not a YDocument.
      console.error(
        `Failed to open websocket connection for ${options.path}.\n:${error}`
      );
    }
  };

  private _user: User.IManager;
  private _currentDrive: Contents.IDrive;
  private _trans: TranslationBundle;
  private _globalAwareness: Awareness | null;
  private _providers: Map<string, IDocumentProvider & IForkProvider>;
  // Keep saves and fork commands on the original provider until its view closes.
  private _providersByKey = new Map<
    string,
    (IDocumentProvider & IForkProvider)[]
  >();
  // This is for emitting signals to be proxied to `Drive.fileChanged`
  private _providerFileChanged = new Signal<this, Contents.IChangedArgs>(this);
  // This is for listening to `Drive.fileChanged` signal
  private _driveFileChanged?: ISignal<Contents.IDrive, Contents.IChangedArgs>;
  private _serverSettings: ServerConnection.ISettings;
  private _documentManager: IDocumentManager | null;
  private _docmanagerSettings: ISettingRegistry.ISettings | null;
  private _providerFactory: IDocumentProviderFactory;
}

/**
 * Yjs sharedModel factory for real-time collaboration.
 */
class SharedModelFactory implements ISharedModelFactory {
  documentFactories: Map<Contents.ContentType, SharedDocumentFactory>;

  /**
   * Shared model factory constructor
   *
   * @param _onCreate Callback on new document model creation
   */
  constructor(
    private _onCreate: (
      options: Contents.ISharedFactoryOptions,
      sharedModel: YDocument<DocumentChange>
    ) => void
  ) {
    this.documentFactories = new Map();
  }

  /**
   * Whether the IDrive supports real-time collaboration or not.
   */
  readonly collaborative = !DISABLE_RTC;

  /**
   * Register a SharedDocumentFactory.
   *
   * @param type Document type
   * @param factory Document factory
   */
  registerDocumentFactory(
    type: Contents.ContentType,
    factory: SharedDocumentFactory
  ) {
    if (this.documentFactories.has(type)) {
      throw new Error(`The content type ${type} already exists`);
    }
    this.documentFactories.set(type, factory);
  }

  /**
   * Create a new `ISharedDocument` instance.
   *
   * It should return `undefined` if the factory is not able to create a `ISharedDocument`.
   */
  createNew(
    options: Contents.ISharedFactoryOptions
  ): ISharedDocument | undefined {
    if (typeof options.format !== 'string') {
      console.warn(`Only defined format are supported; got ${options.format}.`);
      return;
    }

    if (!this.collaborative || !options.collaborative) {
      // Bail if the document model does not support collaboration
      // the `sharedModel` will be the default one.
      return;
    }
    if (this.documentFactories.has(options.contentType)) {
      const factory = this.documentFactories.get(options.contentType);
      if (!factory) {
        return;
      }
      const sharedModel = factory(options);
      this._onCreate(options, sharedModel);
      return sharedModel;
    }

    return;
  }
}

/* -----------------------------------------------------------------------------
| Copyright (c) Jupyter Development Team.
| Distributed under the terms of the Modified BSD License.
|----------------------------------------------------------------------------*/

import { ITranslator, TranslationBundle } from '@jupyterlab/translation';

import {
  JupyterFrontEnd,
  JupyterFrontEndPlugin
} from '@jupyterlab/application';
import {
  WebSocketProvider,
  ExternalChangeNoticePresenter,
  WebSocketAwarenessProvider,
  IAwarenessProviderFactory,
  IDocumentProviderFactory
} from '@jupyter/docprovider';

import { URLExt } from '@jupyterlab/coreutils';
import { MainAreaWidget, ToolbarButton } from '@jupyterlab/apputils';
import { saveIcon, undoIcon } from '@jupyterlab/ui-components';
import { CodeEditor, IEditorServices } from '@jupyterlab/codeeditor';
import { IDocumentManager } from '@jupyterlab/docmanager';
import type {
  DocumentRegistry,
  IDocumentWidget
} from '@jupyterlab/docregistry';
import { FileEditor } from '@jupyterlab/fileeditor';
import { Notebook } from '@jupyterlab/notebook';
import { IRenderMimeRegistry } from '@jupyterlab/rendermime';
import { Contents } from '@jupyterlab/services';
import { ISettingRegistry } from '@jupyterlab/settingregistry';

import { JSONValue, UUID } from '@lumino/coreutils';

import type * as nbformat from '@jupyterlab/nbformat';

import { ConflictDiffWidget } from './conflictDiffWidget';
import { CommandRegistry } from '@lumino/commands';
import { Widget } from '@lumino/widgets';

/**
 * The plugin ID for settings.
 */
const PLUGIN_ID = '@jupyter/docprovider-extension:websocket-provider';

/**
 * Document provider factory that creates WebSocket providers.
 */
class WebSocketDocumentProviderFactory implements IDocumentProviderFactory {
  constructor(options: WebSocketDocumentProviderFactory.IOptions) {
    this._settings = options.settings;
    this._trans = options.translator;
    this._commands = options.commands;
    this._docManager = options.docManager;
    this._shell = options.shell;
    this._contents = options.contents;
    this._editorFactory = options.editorFactory;
    this._rendermime = options.rendermime;
  }

  create(options: IDocumentProviderFactory.IOptions) {
    const shell = this._shell;
    const contents = this._contents;
    const editorFactory = this._editorFactory;
    const rendermime = this._rendermime;
    const path = options.path;

    const onConflictShowNotebookDiff = async (
      localContent: JSONValue,
      originalPath?: string
    ) => {
      const diffPath = originalPath ?? path;
      const serverModel = await contents.get(diffPath, { content: true });
      const widget = new ConflictDiffWidget({
        translator: this._trans,
        editorFactory,
        rendermime
      });
      await widget.create({
        base: serverModel.content as nbformat.INotebookContent,
        remote: localContent as nbformat.INotebookContent
      });
      const main = new MainAreaWidget({ content: widget });
      main.title.label = this._trans.__('Conflict diff: %1', diffPath);
      main.title.closable = true;
      // External-change diffs are informational; ordinary conflicts retain
      // their resolution actions.
      if (originalPath === undefined) {
        main.toolbar.addItem(
          'revertToRemote',
          new ToolbarButton({
            icon: undoIcon,
            label: this._trans.__('Revert to Remote'),
            tooltip: this._trans.__(
              'Discard local changes and reload the server version'
            ),
            onClick: () => {
              const context = this._docManager.findWidget(path)?.context;
              if (context && !context.isDisposed) {
                void context.revert();
              }
            }
          })
        );
        main.toolbar.addItem(
          'saveLocalAs',
          new ToolbarButton({
            icon: saveIcon,
            label: this._trans.__('Save Local As'),
            tooltip: this._trans.__('Save the local version with a new name'),
            onClick: () => {
              const context = this._docManager.findWidget(path)?.context;
              if (context && !context.isDisposed) {
                void context.saveAs();
              }
            }
          })
        );
      }
      shell.add(main, 'main');
      shell.activateById(main.id);
    };

    return new WebSocketProvider({
      path,
      contentType: options.contentType,
      format: options.format,
      model: options.model,
      user: options.user,
      translator: this._trans,
      serverSettings: options.serverSettings,
      autoReload: () => this._settings?.get('autoReload').composite === true,
      showNotice: (notice, beforeSave, createNotice) =>
        ExternalChangeNoticePresenter.forDocument({
          notice,
          beforeSave,
          createNotice,
          shell,
          docManager: this._docManager,
          model: options.model
        }),
      onCloseDocument: () => {
        const views = Array.from(shell.widgets('main')).filter(
          widget =>
            this._docManager.contextForWidget(widget)?.model.sharedModel ===
            options.model
        );
        const current = shell.currentWidget;
        const view = views.find(widget => widget === current) ?? views[0];
        view?.dispose();
      },
      onSwitchDocument: async newPath => {
        const views = Array.from(shell.widgets('main')).filter(
          widget =>
            this._docManager.contextForWidget(widget)?.model.sharedModel ===
            options.model
        );
        const current = shell.currentWidget;
        const view = views.find(widget => widget === current) ?? views[0];
        if (!view) {
          return;
        }
        const context = this._docManager.contextForWidget(view);
        const samePath = context?.path === this._contents.normalize(newPath);
        const restoreView =
          samePath && view instanceof MainAreaWidget
            ? captureViewState(view.content)
            : undefined;
        const restoreReplacementView = async (replacement: IDocumentWidget) => {
          if (replacement instanceof MainAreaWidget) {
            await replacement.revealed;
          }
          if (!replacement.isDisposed) {
            restoreView?.(replacement.content);
          }
        };
        const docManager: WebSocketDocumentProviderFactory.IReplaceDocumentManager =
          this._docManager;
        if (samePath && docManager.replaceDocument) {
          const replacement = await docManager.replaceDocument(view, {
            // The user may switch tabs while the new room is loading.
            get activate() {
              return shell.currentWidget === view;
            }
          });
          await restoreReplacementView(replacement);
          return;
        }
        // When JupyterLab lacks replaceDocument(), dispose the old context
        // before reopening the same path to avoid reusing the old room.
        // The placeholder preserves the tab position for this fallback and Save As.
        const placeholder = new Widget();
        placeholder.id = `jp-external-change-${UUID.uuid4()}`;
        placeholder.title.label = view.title.label;
        const activate = current === view;
        shell.add(placeholder, 'main', {
          mode: 'tab-before',
          ref: view.id,
          activate: false
        });
        context?.dispose();
        views.forEach(widget => widget.dispose());
        try {
          const replacement = this._docManager.open(
            newPath,
            options.contentType === 'notebook' ? 'Notebook' : 'Editor',
            undefined,
            { mode: 'tab-after', ref: placeholder.id, activate }
          );
          if (!replacement) {
            throw new Error(this._trans.__('Could not open %1', newPath));
          }
          await replacement.context.ready;
          await restoreReplacementView(replacement);
        } finally {
          placeholder.dispose();
        }
      },
      onConflictSaveAs: () => this._commands.execute('docmanager:save-as'),
      onConflictRevert: () => this._commands.execute('docmanager:reload'),
      // The diff view is notebook-specific (uses nbdime), so only offer it
      // when the document being opened is a notebook.
      onConflictShowDiff:
        options.contentType === 'notebook'
          ? onConflictShowNotebookDiff
          : undefined
    });
  }
  private _settings: ISettingRegistry.ISettings | null;
  private _trans: TranslationBundle;
  private _commands: CommandRegistry;
  private _docManager: IDocumentManager;
  private _shell: JupyterFrontEnd.IShell;
  private _contents: Contents.IManager;
  private _editorFactory: CodeEditor.Factory;
  private _rendermime: IRenderMimeRegistry;
}

/** Capture the view before its context and shared model are disposed. */
function captureViewState(
  content: Widget
): ((replacement: Widget) => void) | undefined {
  if (content instanceof Notebook) {
    const activeIndex = content.activeCellIndex;
    const activeId = content.activeCell?.model.id;
    const scrollTop = content.outerNode.scrollTop;
    return replacement => {
      if (replacement instanceof Notebook && replacement.widgets.length) {
        const index = replacement.widgets.findIndex(
          cell => cell.model.id === activeId
        );
        replacement.activeCellIndex =
          index >= 0
            ? index
            : Math.min(
                Math.max(0, activeIndex),
                replacement.widgets.length - 1
              );
        replacement.scrollTo(scrollTop);
      }
    };
  }
  if (content instanceof FileEditor) {
    const cursor = content.editor.getCursorPosition();
    return replacement => {
      if (replacement instanceof FileEditor) {
        const editor = replacement.editor;
        const line = Math.max(0, Math.min(cursor.line, editor.lineCount - 1));
        const column = Math.min(
          cursor.column,
          editor.getLine(line)?.length ?? 0
        );
        editor.setCursorPosition({ line, column });
      }
    };
  }
}

namespace WebSocketDocumentProviderFactory {
  export type IReplaceDocumentManager = IDocumentManager & {
    replaceDocument?: (
      widget: Widget,
      options?: DocumentRegistry.IOpenOptions
    ) => Promise<IDocumentWidget>;
  };

  export interface IOptions {
    settings: ISettingRegistry.ISettings | null;
    translator: TranslationBundle;
    commands: CommandRegistry;
    docManager: IDocumentManager;
    shell: JupyterFrontEnd.IShell;
    contents: Contents.IManager;
    editorFactory: CodeEditor.Factory;
    rendermime: IRenderMimeRegistry;
  }
}

/**
 * Awareness provider factory that creates WebSocket awareness providers.
 */
class WebSocketAwarenessProviderFactory implements IAwarenessProviderFactory {
  create(options: IAwarenessProviderFactory.IOptions) {
    const url = URLExt.join(
      options.serverSettings.wsUrl,
      'api/collaboration/room'
    );
    return new WebSocketAwarenessProvider({
      url,
      roomID: options.roomID,
      awareness: options.awareness,
      user: options.user
    });
  }
}

/**
 * Plugin that provides the WebSocket document provider factory.
 */
export const documentProviderFactoryPlugin: JupyterFrontEndPlugin<IDocumentProviderFactory> =
  {
    id: PLUGIN_ID + '-document-factory',
    description: 'Provides a WebSocket document provider factory.',
    requires: [
      ITranslator,
      IEditorServices,
      IRenderMimeRegistry,
      IDocumentManager
    ],
    optional: [ISettingRegistry],
    provides: IDocumentProviderFactory,
    activate: async (
      app: JupyterFrontEnd,
      translator: ITranslator,
      editorServices: IEditorServices,
      rendermime: IRenderMimeRegistry,
      docManager: IDocumentManager,
      settingRegistry: ISettingRegistry | null
    ) => {
      const trans = translator.load('jupyter_collaboration');
      const settings = settingRegistry
        ? await settingRegistry.load(PLUGIN_ID + '-document-factory')
        : null;
      return new WebSocketDocumentProviderFactory({
        settings,
        translator: trans,
        commands: app.commands,
        docManager,
        shell: app.shell,
        contents: app.serviceManager.contents,
        editorFactory: editorServices.factoryService.newInlineEditor,
        rendermime
      });
    }
  };

/**
 * Plugin that provides the WebSocket awareness provider factory.
 */
export const awarenessProviderFactoryPlugin: JupyterFrontEndPlugin<IAwarenessProviderFactory> =
  {
    id: PLUGIN_ID + '-awareness-factory',
    description: 'Provides awareness provider factory.',
    requires: [],
    optional: [],
    provides: IAwarenessProviderFactory,
    activate: async (app: JupyterFrontEnd) => {
      return new WebSocketAwarenessProviderFactory();
    }
  };

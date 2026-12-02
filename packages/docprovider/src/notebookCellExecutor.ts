/* -----------------------------------------------------------------------------
| Copyright (c) Jupyter Development Team.
| Distributed under the terms of the Modified BSD License.
|----------------------------------------------------------------------------*/

import { Dialog, showDialog } from '@jupyterlab/apputils';
import { type ICellModel, type ICodeCellModel } from '@jupyterlab/cells';
import { URLExt } from '@jupyterlab/coreutils';
import {
  INotebookCellExecutor,
  KernelError,
  runCell
} from '@jupyterlab/notebook';
import { ServerConnection } from '@jupyterlab/services';
import { nullTranslator } from '@jupyterlab/translation';
import { UUID } from '@lumino/coreutils';

type RunCellOptions = INotebookCellExecutor.IRunCellOptions;

interface ISequence {
  clientId: string;
  next: number;
}

/** MurmurHash2 with seed 0, over UTF-8 bytes. */
function hashCellSource(source: string): string {
  const bytes = new TextEncoder().encode(source);
  const data = new DataView(bytes.buffer);
  const multiplier = 0x5bd1e995;
  let hash = bytes.length;
  let offset = 0;
  for (; offset + 4 <= bytes.length; offset += 4) {
    let word = Math.imul(data.getUint32(offset, true), multiplier);
    word = Math.imul(word ^ (word >>> 24), multiplier);
    hash = Math.imul(hash, multiplier) ^ word;
  }
  if (offset < bytes.length) {
    for (let index = offset; index < bytes.length; index++) {
      hash ^= bytes[index] << (8 * (index - offset));
    }
    hash = Math.imul(hash, multiplier);
  }
  hash = Math.imul(hash ^ (hash >>> 13), multiplier);
  return ((hash ^ (hash >>> 15)) >>> 0).toString();
}

/** Submit notebook execution batches and receive results through collaboration. */
export class NotebookCellServerExecutor implements INotebookCellExecutor {
  constructor(options: { serverSettings?: ServerConnection.ISettings }) {
    this._serverSettings =
      options.serverSettings ?? ServerConnection.makeSettings();
  }

  runCell(options: RunCellOptions): Promise<boolean> {
    return this.runCells([options]);
  }

  async runCells(options: readonly RunCellOptions[]): Promise<boolean> {
    const first = options[0];
    if (!first) {
      return true;
    }
    if (!first.notebook.collaborative || !first.sessionContext) {
      return (await Promise.all(options.map(runCell))).every(Boolean);
    }

    const code = options.filter(option => option.cell.model.type === 'code');
    const cells = code.map(({ cell }) => ({
      cell_id: cell.model.sharedModel.getId(),
      source_hash: hashCellSource(cell.model.sharedModel.getSource())
    }));
    const localResults = Promise.all(
      options.filter(option => option.cell.model.type !== 'code').map(runCell)
    );
    if (!code.length) {
      return (await localResults).every(Boolean);
    }

    const { notebook, sessionContext, sessionDialogs } = first;
    const trans = (first.translator ?? nullTranslator).load('jupyterlab');
    const fail = async (message: string): Promise<boolean> => {
      for (const { cell, onCellExecuted } of code) {
        if (!cell.isDisposed) {
          onCellExecuted({ cell, success: false });
        }
      }
      await showDialog({
        title: trans.__('Notebook execution'),
        body: message,
        buttons: [Dialog.okButton()]
      });
      return false;
    };

    if (sessionContext.isTerminating) {
      return fail(trans.__('The kernel is terminating.'));
    }
    if (sessionContext.pendingInput) {
      return fail(
        trans.__('Reply to the pending kernel input before running cells.')
      );
    }
    if (sessionContext.hasNoKernel) {
      const shouldSelect = await sessionContext.startKernel();
      if (shouldSelect && sessionDialogs) {
        await sessionDialogs.selectKernel(sessionContext);
      }
    }

    const kernelId = sessionContext.session?.kernel?.id;
    if (!kernelId) {
      for (const { cell } of code) {
        cell.model.sharedModel.transact(() => {
          (cell.model as ICodeCellModel).clearExecution();
        });
      }
      return (await localResults).every(Boolean);
    }
    const documentId = notebook.sharedModel.getState('document_id');
    if (typeof documentId !== 'string' || !documentId) {
      return fail(
        trans.__(
          'Wait for the shared notebook to connect, then run the cells again.'
        )
      );
    }

    let sequences = this._sequences.get(notebook);
    if (!sequences) {
      sequences = new Map();
      this._sequences.set(notebook, sequences);
    }
    const key = JSON.stringify([documentId, kernelId]);
    let sequence = sequences.get(key);
    if (!sequence) {
      sequence = { clientId: UUID.uuid4(), next: 0 };
      sequences.set(key, sequence);
    }
    const reset = () => {
      if (sequences.get(key) === sequence) {
        sequences.delete(key);
      }
    };
    const url = URLExt.join(
      this._serverSettings.baseUrl,
      'api/kernels',
      encodeURIComponent(kernelId),
      'execute'
    );
    // A fast cell can finish over collaboration before the HTTP reply arrives.
    const observers = code.map(option => observeExecution(option));
    let response: Response;
    try {
      response = await ServerConnection.makeRequest(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            document_id: documentId,
            cells,
            client_id: sequence.clientId,
            sequence: sequence.next++,
            request_id: UUID.uuid4()
          })
        },
        this._serverSettings
      );
    } catch {
      observers.forEach(observer => observer.dispose());
      reset();
      return fail(
        trans.__(
          'Could not confirm that the server queued the cells. Check their execution state before rerunning.'
        )
      );
    }

    if (response.status !== 200) {
      observers.forEach(observer => observer.dispose());
      reset();
      if (response.status === 409) {
        const conflict: unknown = await response.json().catch(() => undefined);
        if (conflict && typeof conflict === 'object' && 'error' in conflict) {
          if (conflict.error === 'source_mismatch') {
            return fail(
              trans.__(
                'A cell source changed. Review the synchronized notebook, then run the cells again.'
              )
            );
          }
          if (conflict.error === 'session_reset') {
            return fail(
              trans.__(
                'The server reset execution ordering. Review the notebook, then run the affected cells again.'
              )
            );
          }
        }
      }
      return fail(
        trans.__(
          'The server rejected the execution request (HTTP %1).',
          response.status
        )
      );
    }

    observers.forEach(observer => observer.accept());
    return (await localResults).every(Boolean);
  }

  private _serverSettings: ServerConnection.ISettings;
  private _sequences = new WeakMap<
    RunCellOptions['notebook'],
    Map<string, ISequence>
  >();
}

function observeExecution({
  cell,
  onCellExecuted,
  onCellExecutionScheduled
}: RunCellOptions): { accept: () => void; dispose: () => void } {
  const model = cell.model as ICodeCellModel;
  let accepted = false;
  let completed: { success: boolean; error?: KernelError } | undefined;

  const dispose = () => {
    model.stateChanged.disconnect(onChange);
    cell.disposed.disconnect(dispose);
  };
  const finish = () => {
    if (accepted && completed && !cell.isDisposed) {
      onCellExecuted({ cell, ...completed });
    }
  };
  const onChange = (_: ICellModel, change: { name: string }) => {
    if (
      model.executionState !== 'idle' ||
      (change.name !== 'executionState' && change.name !== 'executionCount')
    ) {
      return;
    }
    const error = model.outputs
      .toJSON()
      .find(output => output.output_type === 'error');
    completed = { success: !error };
    if (
      error &&
      'ename' in error &&
      typeof error.ename === 'string' &&
      'evalue' in error &&
      typeof error.evalue === 'string' &&
      'traceback' in error &&
      Array.isArray(error.traceback)
    ) {
      const traceback: string[] = [];
      for (const line of error.traceback) {
        if (typeof line === 'string') {
          traceback.push(line);
        }
      }
      completed.error = new KernelError({
        status: 'error',
        execution_count: model.executionCount ?? 0,
        ename: error.ename,
        evalue: error.evalue,
        traceback
      });
    }
    dispose();
    finish();
  };
  model.stateChanged.connect(onChange);
  cell.disposed.connect(dispose);
  return {
    accept: () => {
      if (!cell.isDisposed) {
        onCellExecutionScheduled({ cell });
        accepted = true;
        finish();
      }
    },
    dispose
  };
}

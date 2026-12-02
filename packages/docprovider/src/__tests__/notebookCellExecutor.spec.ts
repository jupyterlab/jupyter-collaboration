// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

/** @jest-environment node */

import { ServerConnection } from '@jupyterlab/services';
import { showDialog } from '@jupyterlab/apputils';
import { Signal } from '@lumino/signaling';
import type { INotebookCellExecutor } from '@jupyterlab/notebook';
import { NotebookCellServerExecutor } from '../notebookCellExecutor';

jest.mock('@jupyterlab/apputils', () => ({
  Dialog: { okButton: jest.fn() },
  showDialog: jest.fn()
}));
jest.mock('@jupyterlab/notebook', () => ({ runCell: jest.fn() }));
jest.mock('@jupyterlab/services', () => ({
  ServerConnection: {
    makeRequest: jest.fn(),
    makeSettings: () => ({ baseUrl: '/user/test/' })
  }
}));

describe('NotebookCellServerExecutor', () => {
  const request = jest.mocked(ServerConnection.makeRequest);

  function options(): INotebookCellExecutor.IRunCellOptions[] {
    const notebook = {
      collaborative: true,
      sharedModel: { getState: () => 'json:notebook:file' }
    };
    return ['', 'é🙂'].map((source, index) => {
      const model = {
        type: 'code',
        executionState: 'idle',
        outputs: { toJSON: () => [] },
        sharedModel: {
          getId: () => `cell-${index}`,
          getSource: () => source
        }
      };
      const cell = {
        model: Object.assign(model, { stateChanged: new Signal(model) })
      };
      return {
        notebook,
        sessionContext: { session: { kernel: { id: 'kernel' } } },
        cell: Object.assign(cell, { disposed: new Signal(cell) }),
        onCellExecuted: jest.fn(),
        onCellExecutionScheduled: jest.fn()
      } as unknown as INotebookCellExecutor.IRunCellOptions;
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('submits one ordered batch and reports acceptance as scheduling', async () => {
    const executor = new NotebookCellServerExecutor({});
    const batch = options();
    request.mockResolvedValue(new Response(null, { status: 200 }));

    await expect(executor.runCells(batch)).resolves.toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe(
      '/user/test/api/kernels/kernel/execute'
    );
    expect(JSON.parse(String(request.mock.calls[0][1].body))).toEqual({
      cells: [
        { cell_id: 'cell-0', source_hash: '0' },
        { cell_id: 'cell-1', source_hash: '2032155584' }
      ],
      document_id: 'json:notebook:file',
      client_id: expect.any(String),
      request_id: expect.any(String),
      sequence: 0
    });
    expect(batch[0].onCellExecutionScheduled).toHaveBeenCalled();
    expect(batch[0].onCellExecuted).not.toHaveBeenCalled();
    const model = batch[0].cell.model;
    (
      model.stateChanged as unknown as Signal<typeof model, { name: string }>
    ).emit({
      name: 'executionCount'
    });
    expect(batch[0].onCellExecuted).toHaveBeenCalledWith({
      cell: batch[0].cell,
      success: true
    });
  });

  it('starts a new sequence after a source conflict without retrying', async () => {
    const executor = new NotebookCellServerExecutor({});
    const batch = options();
    request
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: 'source_mismatch', cell_id: 'cell-0' }),
          {
            status: 409
          }
        )
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    await expect(executor.runCells(batch)).resolves.toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    expect(showDialog).toHaveBeenCalled();
    await expect(executor.runCells(batch)).resolves.toBe(true);
    const [first, second] = request.mock.calls.map(([, init]) =>
      JSON.parse(String(init.body))
    );
    expect(second.sequence).toBe(0);
    expect(second.client_id).not.toBe(first.client_id);
  });
});

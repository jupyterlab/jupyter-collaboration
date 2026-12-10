// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import {
  expect,
  galata,
  IJupyterLabPageFixture,
  test
} from '@jupyterlab/galata';
import type { User } from '@jupyterlab/services';
import * as path from 'path';

async function writeCell(page: IJupyterLabPageFixture, cellIndex: number, source: string): Promise<boolean> {
  if (!(await page.notebook.isAnyActive())) {
    return false;
  }

  const cellType = await page.notebook.getCellType(cellIndex);

  if (
    !(await page.notebook.isCellSelected(cellIndex)) &&
    !(await page.notebook.selectCells(cellIndex))
  ) {
    return false;
  }

  await page.notebook.enterCellEditingMode(cellIndex);

  const keyboard = page.keyboard;
  await keyboard.press('Control+A');
  // give CodeMirror time to style properly
  await keyboard.type(source, { delay: 0 });

  await page.notebook.leaveCellEditingMode(cellIndex);

  // give CodeMirror time to style properly
  if (cellType === 'code') {
    await page.waitForTimeout(500);
  }

  return true;
}

test.describe('Initialization', () => {
  const pathUntitled = 'Untitled.ipynb';
  const exampleNotebook = 'OutputExamples.ipynb';
  let guestPage: IJupyterLabPageFixture;

  test.beforeEach(
    async ({
      page,
      request,
      baseURL,
      browser,
      tmpPath,
      waitForApplication
    }) => {
      const contents = galata.newContentsHelper(request);
      await contents.uploadFile(
        path.resolve(
          __dirname,
          `data/${exampleNotebook}`
        ),
        `${tmpPath}/${exampleNotebook}`
      );

      // Create a new client
      const user: User.IUser = {
        permissions: {},
        identity: {
          username: 'jovyan_2',
          name: 'jovyan_2',
          display_name: 'jovyan_2',
          initials: 'JP',
          color: 'var(--jp-collaborator-color2)'
        }
      };
      const { page: newPage } = await galata.newPage({
        baseURL: baseURL!,
        browser,
        mockUser: user,
        tmpPath,
        waitForApplication
      });
      guestPage = newPage;

      await guestPage.evaluate(() => {
        // Acknowledge any dialog
        window.galataip.on('dialog', d => {
          d?.resolve();
        });
      });
    }
  );

  test.afterEach(async ({ page, request, tmpPath }) => {
    const contents = galata.newContentsHelper(request);
    await contents.deleteFile(`${tmpPath}/${exampleNotebook}`);
    // Make sure to close the page to remove the client
    // from the awareness
    await guestPage.close();
    await page.close();
  });

  test('Create a notebook', async ({ page, request, tmpPath }) => {
    // Renaming does not work
    await page.notebook.createNew();
    await page.notebook.activate(pathUntitled);
    await guestPage.filebrowser.refresh();
    await guestPage.notebook.open(pathUntitled);

    const nbPanel = await page.notebook.getNotebookInPanelLocator();
    expect.soft(await nbPanel?.screenshot()).toMatchSnapshot(
      'initialization-create-notebook-host.png'
    );

    const nbPanelGuest = await guestPage.notebook.getNotebookInPanelLocator();
    expect(await nbPanelGuest?.screenshot()).toMatchSnapshot(
      'initialization-create-notebook-guest.png'
    );

    await page.notebook.close(true);
    await guestPage.notebook.close(true);
    const contents = galata.newContentsHelper(request);
    await contents.deleteFile(`${tmpPath}/${pathUntitled}`);
  });

  test('Open a notebook', async ({ page }) => {
    await page.filebrowser.refresh();
    await page.notebook.open(exampleNotebook);
    await page.notebook.activate(exampleNotebook);

    await guestPage.filebrowser.refresh();
    await guestPage.notebook.open(exampleNotebook);
    await guestPage.notebook.activate(exampleNotebook);

    const nbPanel = await page.notebook.getNotebookInPanelLocator();
    expect.soft(await nbPanel?.screenshot()).toMatchSnapshot(
      'initialization-open-notebook-host.png'
    );

    const nbPanelGuest = await guestPage.notebook.getNotebookInPanelLocator();
    expect(await nbPanelGuest?.screenshot()).toMatchSnapshot(
      'initialization-open-notebook-guest.png'
    );

    await page.notebook.close(true);
    await guestPage.notebook.close(true);
  });

  test('Rename a notebook', async ({ page, tmpPath }) => {
    await page.filebrowser.refresh();
    await page.notebook.open(exampleNotebook);
    await page.notebook.activate(exampleNotebook);

    await guestPage.filebrowser.refresh();
    await guestPage.notebook.open(exampleNotebook);
    await guestPage.notebook.activate(exampleNotebook);

    // Enter edit mode on cell number three
    await page.notebook.enterCellEditingMode(3);
    expect(await page.notebook.isCellInEditingMode(3)).toBe(true);

    const oldPath = `${tmpPath}/${exampleNotebook}`;
    const newPath = `${tmpPath}/differentName.ipynb`;

    // Rename notebook
    await page.contents.renameFile(oldPath, newPath);

    // The document context in the other client should receive the rename too.
    await expect(
      guestPage.locator('.lm-TabBar-tabLabel', {
        hasText: 'differentName.ipynb'
      })
    ).toBeVisible();

    // Intercept REST API save endpoint
    let savedUsingRestAPI = false;
    const saveRoutePattern = `**/api/contents/${newPath}**`;
    await page.route(saveRoutePattern, route => {
      if (route.request().method() === 'PUT') {
        savedUsingRestAPI = true;
      }
      route.continue();
    });

    // Save the notebook manually
    await page.notebook.save();

    // Wait three seconds to make sure the cell does not jump
    await page.waitForTimeout(3000);

    // The save operation should not trigger a PUT to the renamed path,
    // instead the save request should have gone through the websocket.
    expect.soft(savedUsingRestAPI).toBe(false);

    // This tests against a out-of-band reloads that can cause
    // change of active cell and of the notebook edit/command mode
    expect(await page.notebook.isCellInEditingMode(3)).toBe(true);

    // Cleanup network route
    await page.unroute(saveRoutePattern);

    // Rename it back for cleanup
    await page.contents.renameFile(newPath, oldPath);
  });
});

test.describe('Ten clients', () => {
  test.setTimeout(120000);

  const numClients = 10;
  const pathUntitled = 'Untitled.ipynb';
  let guestPages: Array<IJupyterLabPageFixture> = [];

  test.beforeEach(
    async ({ page, baseURL, browser, tmpPath, waitForApplication }) => {

      // Renaming does not work
      await page.notebook.createNew();

      for (let i = 0; i < numClients; i++) {
        // Create a new client
        const user: User.IUser = {
          permissions: {},
          identity: {
            username: 'jovyan_' + i,
            name: 'jovyan_' + i,
            display_name: 'jovyan_' + i,
            initials: 'JP',
            color: `var(--jp-collaborator-color${i}, --jp-collaborator-color2)`
          }
        };
        const { page: guestPage } = await galata.newPage({
          baseURL: baseURL!,
          browser,
          mockUser: user,
          tmpPath,
          waitForApplication
        });

        await guestPage.evaluate(() => {
          // Acknowledge any dialog
          window.galataip.on('dialog', d => {
            d?.resolve();
          });
        });
        guestPages.push(guestPage);
      }

      // FIXME instantiating multiple page at once does not work.
      // guestPages = (
      //   await Promise.all(
      //     new Array(numClients).fill(0).map(async (v, i) => {
      //       // Needs delay between pages otherwise instatiation crashes
      //       await page.waitForTimeout(i * 500);

      //       // Create a new client
      //       const user: Partial<User.IUser> = {
      //         identity: {
      //           username: 'jovyan_' + i,
      //           name: 'jovyan_' + i,
      //           display_name: 'jovyan_' + i,
      //           initials: 'JP',
      //           color: 'var(--jp-collaborator-color2)'
      //         }
      //       };
      //       return galata.newPage({
      //         baseURL: baseURL!,
      //         browser,
      //         mockUser: user,
      //         tmpPath,
      //         waitForApplication: () => Promise.resolve()
      //       });
      //     })
      //   )
      // ).map(({ page }) => page);
    }
  );

  test.afterEach(async ({ request, tmpPath }) => {
    const contents = galata.newContentsHelper(request);
    await contents.deleteFile(`${tmpPath}/${pathUntitled}`);
    // Make sure to close the page to remove the client
    // from the awareness
    await Promise.all(guestPages.map(guestPage => guestPage.close()));
    guestPages = [];
  });

  test.skip('Adds a new cell', async ({ page }) => {
    await page.filebrowser.refresh();
    await page.notebook.open(pathUntitled);
    const numCells = await page.notebook.getCellCount();

    await Promise.all(
      guestPages.map(async p => {
        await p.filebrowser.refresh();
        await p.notebook.open(pathUntitled);
        await p.notebook.clickToolbarItem('insert');
      })
    );

    await page.waitForCondition(
      async () => (await page.notebook.getCellCount()) === numCells + numClients
    );

    const nbPanel = await page.notebook.getNotebookInPanelLocator();
    expect(await nbPanel?.screenshot()).toMatchSnapshot(
      'ten-clients-add-a-new-cell.png'
    );
  });

  test.skip('Creates a cell and write on it', async ({ page }) => {
    await page.filebrowser.refresh();
    await page.notebook.open(pathUntitled);

    await Promise.all(
      guestPages.map(async (p, i) => {
        await p.filebrowser.refresh();
        await p.notebook.open(pathUntitled);
        await p.notebook.clickToolbarItem('insert');
        await writeCell(p, i, `Guest client ${i}`);

        await page.waitForSelector(`text=Guest client ${i}`);
      })
    );

    await expect.soft(page.locator('.jp-Cell')).toHaveCount(guestPages.length + 1)
    const count = await page.getByText('Guest client').count();
    // Some client may override the cell of other clients => we don't check for strict equality
    expect(count).toBeGreaterThan(1);
    expect(count).toBeLessThanOrEqual(guestPages.length);
  });

  test.skip('Sets the first cell', async ({ page }) => {
    await page.filebrowser.refresh();
    await page.notebook.open(pathUntitled);

    await Promise.all(
      guestPages.map(async (p, i) => {
        await p.filebrowser.refresh();
        await p.notebook.open(pathUntitled);
        await p.locator('.jp-Cell >> .cm-editor').first().click();
        await p.keyboard.press('Enter');
        await p.keyboard.type(`Guest client ${i}`);

        await p.locator(`text=Guest client ${i}`).waitFor();
      })
    );

    // Wait for all update to reach the master page
    await page.waitForTimeout(2000);

    await Promise.all(
      guestPages.map((p, i) =>
        expect(page.locator('.jp-Cell >> nth=0 >> .cm-editor')).toHaveText(
          new RegExp(`${i}`)
        )
      )
    );
  });
});

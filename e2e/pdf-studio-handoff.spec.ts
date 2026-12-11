import { test, expect } from './support/fixtures';
import { seedConversation, seedMessage } from './support/mockBackend';

test.use({
  backendOptions: {
    conversations: [seedConversation('pdf-chat', 'Research Notes', '2026-06-01T00:00:00.000Z')],
    messages: [
      seedMessage('pdf-user', 'pdf-chat', 'Summarize the research results.', '2026-06-01T00:00:01.000Z', 'user'),
      seedMessage('pdf-assistant', 'pdf-chat', 'The findings support the original hypothesis.', '2026-06-01T00:00:02.000Z', 'assistant'),
    ],
  },
});

test('opens the active conversation in PDF Studio with its title and messages', async ({ app, page }) => {
  await app.open();
  await app.openChat('Research Notes');
  await expect(app.message('The findings support the original hypothesis.')).toBeVisible();

  await page.getByRole('button', { name: 'Export chat' }).click();
  await page.getByRole('menuitem', { name: 'Open in PDF Studio' }).click();

  await expect(page.getByRole('heading', { name: 'PDF & Documents' })).toBeVisible();
  const source = page.locator('textarea').first();
  await expect(source).toHaveValue(/# Research Notes/);
  await expect(source).toHaveValue(/## You/);
  await expect(source).toHaveValue(/Summarize the research results\./);
  await expect(source).toHaveValue(/## Solo AI \(GPT OSS 120B\)/);
  await expect(source).toHaveValue(/The findings support the original hypothesis\./);
});

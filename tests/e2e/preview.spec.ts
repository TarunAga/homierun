import { test, expect } from '@playwright/test'

test('offline round preview works on a phone without contacting a provider', async ({ page, baseURL }) => {
  const external: string[] = []
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin === baseURL) return route.continue()
    external.push(url.origin)
    return route.abort()
  })
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto('/')
  await expect(page.getByText('200 m')).toBeVisible()
  await page.getByRole('button', { name: 'Round 5' }).click()
  await expect(page.getByText('104.4 m')).toBeVisible()
  await expect(page.getByText('Next zone')).toHaveCount(0)
  expect(await page.evaluate(() => document.body.scrollWidth)).toBeLessThanOrEqual(375)
  expect(external).toEqual([])
})

test('deep links have a way back to the preview', async ({ page }) => {
  for (const path of ['/join', '/lobby/demo', '/match/demo', '/results/demo']) {
    await page.goto(path)
    await page.getByRole('link', { name: 'Explore the rounds' }).click()
    await expect(page.getByRole('button', { name: 'Round 1' })).toBeVisible()
  }
})

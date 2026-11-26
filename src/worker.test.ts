import { assert, test } from 'orca/testing'
import { isWslWorkspacePath } from './worker.ts'

test('worker: WSL UNC workspace paths are recognised, native paths are not', () => {
  assert.equal(isWslWorkspacePath('\\\\wsl.localhost\\Ubuntu\\home\\me\\proj'), true)
  assert.equal(isWslWorkspacePath('//wsl.localhost/Ubuntu/home/me/proj'), true)
  assert.equal(isWslWorkspacePath('\\\\wsl$\\Ubuntu\\home\\me\\proj'), true)
  assert.equal(isWslWorkspacePath('\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\me\\proj'), true)
  assert.equal(isWslWorkspacePath('C:\\Users\\me\\proj'), false)
  assert.equal(isWslWorkspacePath('/Users/me/proj'), false)
  assert.equal(isWslWorkspacePath('\\\\server\\share\\proj'), false)
})

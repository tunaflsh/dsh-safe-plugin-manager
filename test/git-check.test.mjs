import assert from 'node:assert/strict'
import { test } from 'node:test'

import { classifyGithubConnectionFailure, githubRepositoryOf } from '../lib/git-check.js'

test('a GitHub connection check reads every git form core checks', () => {
  /* The repository line is what `git ls-remote` runs; credentials stay in it
   * for the run and are dropped only from the recorded command line. */
  assert.deepEqual(githubRepositoryOf('github:owner/repo#0123456789abcdef0123456789abcdef01234567'), {
    host: 'github.com',
    repository: 'https://github.com/owner/repo',
  })
  assert.deepEqual(githubRepositoryOf('git@github.com:owner/repo.git'), {
    host: 'github.com',
    repository: 'git@github.com:owner/repo.git',
  })
  assert.deepEqual(githubRepositoryOf('git+https://github.com/owner/repo.git#main'), {
    host: 'github.com',
    repository: 'https://github.com/owner/repo.git',
  })
  assert.deepEqual(githubRepositoryOf('https://github.com/owner/repo'), {
    host: 'github.com',
    repository: 'https://github.com/owner/repo',
  })
  /* A GitHub subdomain is checked too, as core checks it. */
  assert.equal(githubRepositoryOf('https://gist.github.com/owner/hash')?.host, 'gist.github.com')
})

test('a connection check skips what core does not check', () => {
  /* Other hosts, registry specs, local paths and tarball URLs are not GitHub repositories. */
  assert.equal(githubRepositoryOf('gitlab:owner/repo'), undefined)
  assert.equal(githubRepositoryOf('https://gitlab.com/owner/repo'), undefined)
  assert.equal(githubRepositoryOf('my-plugin@1.0.0'), undefined)
  assert.equal(githubRepositoryOf('/tmp/my-bundle'), undefined)
  assert.equal(githubRepositoryOf('https://github.com/owner/repo/archive.tgz'), undefined)
  assert.equal(githubRepositoryOf(''), undefined)
  assert.equal(githubRepositoryOf(undefined), undefined)
})

test('only a network failure or the deadline is read as a connection failure', () => {
  assert.equal(
    classifyGithubConnectionFailure("fatal: unable to access 'https://github.com/o/r/': Could not resolve host: github.com\n", false),
    'network',
  )
  assert.equal(
    classifyGithubConnectionFailure('ssh: Could not resolve hostname github.com: Name or service not known\n', false),
    'network',
  )
  /* Credentials are pnpm's business: a private repository must still be installed. */
  assert.equal(classifyGithubConnectionFailure('git@github.com: Permission denied (publickey).\n', false), 'permission')
  /* An answer from the host is not a connection failure either. */
  assert.equal(classifyGithubConnectionFailure('remote: Repository not found\n', false), 'unknown')
  assert.equal(classifyGithubConnectionFailure('', true), 'timeout')
})

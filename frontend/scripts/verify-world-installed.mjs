import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const safePath = (path) =>
    typeof path === 'string' &&
    /^[a-zA-Z0-9._/-]+$/.test(path) &&
    !path.startsWith('/') &&
    !path.split('/').some((part) => !part || part === '.' || part === '..') &&
    !path.endsWith('.blend');

/** Verify the actual installed package, not the mutable dependency directory of a checkout. */
export function verifyPackageDirectory(root, members) {
    const expected = new Map();
    for (const member of members) {
        if (
            !safePath(member.path) ||
            expected.has(member.path) ||
            !Number.isSafeInteger(member.bytes) ||
            member.bytes < 0 ||
            !/^[a-f0-9]{64}$/.test(member.sha256)
        ) {
            throw new Error('Invalid World provenance member');
        }
        expected.set(member.path, member);
    }
    const actual = new Set();
    function walk(relative = '') {
        for (const entry of readdirSync(join(root, relative), { withFileTypes: true })) {
            const path = relative ? `${relative}/${entry.name}` : entry.name;
            if (!safePath(path)) throw new Error('Unexpected World package path: ' + path);
            if (entry.isDirectory()) {
                // Reject even empty directories outside the reviewed pack.
                if (![...expected.keys()].some((name) => name.startsWith(path + '/')))
                    throw new Error('Unexpected World package directory: ' + path);
                walk(path);
            } else {
                const member = expected.get(path);
                if (!entry.isFile() || !member)
                    throw new Error('Unexpected World package file: ' + path);
                const bytes = readFileSync(join(root, path));
                if (bytes.length !== member.bytes || sha256(bytes) !== member.sha256)
                    throw new Error('World package member integrity mismatch: ' + path);
                actual.add(path);
            }
        }
    }
    walk();
    if (actual.size !== expected.size) throw new Error('Missing World package member');
    return actual.size;
}

function verifyInstalledWorld() {
    const provenance = JSON.parse(
        readFileSync(new URL('../vendor/world-0.15.0-provenance.json', import.meta.url), 'utf8')
    );
    const host = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const expectedSpecifier = `git+https://github.com/democratizedspace/world.git#${provenance.sourceCommit}`;
    const expectedTransport = `https://codeload.github.com/democratizedspace/world/tar.gz/${provenance.sourceCommit}`;
    if (
        !/^[a-f0-9]{40}$/.test(provenance.sourceCommit) ||
        provenance.name !== '@democratizedspace/world' ||
        provenance.dependencySpecifier !== expectedSpecifier ||
        provenance.lockedTransport !== expectedTransport ||
        host.dependencies[provenance.name] !== expectedSpecifier ||
        provenance.members.length !== 48
    )
        throw new Error('World source provenance mismatch');
    const root = fileURLToPath(
        new URL('../node_modules/@democratizedspace/world/', import.meta.url)
    );
    const count = verifyPackageDirectory(root, provenance.members);
    console.log(`Verified exact installed World ${provenance.version}: ${count} qualified members`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
    verifyInstalledWorld();

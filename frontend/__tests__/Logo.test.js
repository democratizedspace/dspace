/** @jest-environment node */
import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';

const logoFile = path.join(__dirname, '../src/components/Logo.astro');

describe('Logo.astro', () => {
    it('includes descriptive alt text', () => {
        const content = fs.readFileSync(logoFile, 'utf8');
        expect(content).toMatch(/alt="[^"]*rocket[^"]*"/i);
    });

    it('uses the full vector logo and preserves intrinsic dimensions', () => {
        const content = fs.readFileSync(logoFile, 'utf8');
        expect(content).toMatch(/src="\/assets\/logo\.svg"/);
        expect(content).toMatch(/width="822"/);
        expect(content).toMatch(/height="722"/);
        expect(
            fs.readFileSync(path.join(__dirname, '../public/assets/logo.svg'), 'utf8')
        ).toContain('viewBox="0 0 822 722"');
    });

    it('prefers a square vector favicon and retains compatibility assets', () => {
        const publicDir = path.join(__dirname, '../public');
        const layout = fs.readFileSync(path.join(__dirname, '../src/layouts/Layout.astro'), 'utf8');
        expect(layout).toMatch(/<link rel="icon" type="image\/x-icon" href="\/favicon\.ico" \/>/);
        expect(layout).toMatch(
            /<link rel="icon" type="image\/svg\+xml" sizes="any" href="\/favicon\.svg" \/>/
        );
        expect(fs.readFileSync(path.join(publicDir, 'favicon.svg'), 'utf8')).toContain(
            'viewBox="0 0 64 64"'
        );
        const manifest = JSON.parse(
            fs.readFileSync(path.join(publicDir, 'manifest.webmanifest'), 'utf8')
        );
        expect(manifest.icons).toContainEqual({
            src: '/favicon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
        });
        for (const asset of ['favicon.ico', 'assets/logo.png']) {
            expect(fs.statSync(path.join(publicDir, asset)).size).toBeGreaterThan(0);
        }
        expect(layout).toMatch(/image: '\/assets\/logo\.png'/);
    });

    it('uses clamp for responsive sizing', () => {
        const content = fs.readFileSync(logoFile, 'utf8');
        expect(content).toMatch(/width: clamp\(4rem, 20vw, 8rem\);/);
        expect(content).toMatch(/height: auto;/);
    });
});

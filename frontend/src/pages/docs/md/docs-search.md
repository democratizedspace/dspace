---
title: 'Docs search'
slug: 'docs-search'
---

# Docs search

Use the search box on the `/docs` page to find documentation by title or by the words inside each
page.

## How it works

- **Title + content search**: Typing a word like `turbine` matches docs whose titles _or_ body text
  contain that word.
- **Exact phrases**: Put double quotes around words that must appear together in order.
  For example, `"rocket engine" 3D printed` requires the phrase `rocket engine` and both
  words `3D` and `printed`. The two individual words can appear anywhere in the document.
- **Feature filters**: Use `has:image` or `has:link` outside the quotes to filter by those
  features. You can combine them with words and phrases. Filters alone do not show snippets.

## Snippets

When a match comes from the body text, the docs list shows a short snippet under the link:

- The snippet shows the first matching word or phrase in alphabetical order.
- It includes up to **two words before and two words after** the match.
- The matched word or phrase is **bolded**.

The snippet updates as you type and disappears when the search box is cleared.

Example long token: docssearchsnippettokenwithoutbreakpoints1234567890abcdefghijklmnopqrstuvwxyz

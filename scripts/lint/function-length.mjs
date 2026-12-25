// @ts-check
// A long function hides what it decides. The lines a function holds itself are counted, without the functions
// inside it, so a component or a factory made of small named functions is not a long function.
const limit = 150;

/** @typedef {import('estree').Node & {parent?: import('estree').Node}} Node */

/** @type {import('eslint').Rule.RuleModule} */
export const functionLength = {
  meta: {
    type: 'suggestion',
    schema: [],
    messages: { long: 'This function holds {{lines}} lines of its own; the limit is {{limit}}. Divide it by subject.' },
  },
  create(context) {
    /** @type {number[]} The lines of the functions inside each open function. */
    const inside = [];
    const open = () => void inside.push(0);
    /** @param {Node} node */
    const close = node => {
      const inner = inside.pop() ?? 0;
      if (!node.loc) return;
      const total = node.loc.end.line - node.loc.start.line + 1;
      const outer = inside.length - 1;
      if (total > 1 && outer >= 0) inside[outer] = (inside[outer] ?? 0) + total;
      const lines = total - inner;
      if (lines > limit)
        context.report({ node, messageId: 'long', data: { lines: String(lines), limit: String(limit) } });
    };
    return {
      FunctionDeclaration: open,
      FunctionExpression: open,
      ArrowFunctionExpression: open,
      'FunctionDeclaration:exit': close,
      'FunctionExpression:exit': close,
      'ArrowFunctionExpression:exit': close,
    };
  },
};

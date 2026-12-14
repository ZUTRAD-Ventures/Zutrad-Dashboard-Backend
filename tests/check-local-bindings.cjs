// Parse every JS/JSX module and verify relative imports and exports without installing app dependencies.
// Requires TypeScript (npm install --prefix <temporary-directory> typescript, or NODE_PATH=$(npm root -g)).
const ts = require('typescript');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const walk = d => fs.readdirSync(d, {withFileTypes:true}).flatMap(e => e.isDirectory() ? (['node_modules','legacy-reference','.git'].includes(e.name)?[]:walk(path.join(d,e.name))) : [path.join(d,e.name)]);
const files = walk(root).filter(f => /\.(js|mjs)$/.test(f));
const opts = {allowJs:true, checkJs:false, noEmit:true, jsx:ts.JsxEmit.Preserve, module:ts.ModuleKind.ESNext, moduleResolution:ts.ModuleResolutionKind.Bundler, target:ts.ScriptTarget.ESNext, skipLibCheck:true, noLib:true};
const program = ts.createProgram(files,opts), checker = program.getTypeChecker();
const errors = [], externals = new Set(); let edges = 0, bindings = 0;
for (const f of files) {
  const sf = program.getSourceFile(f);
  for (const d of program.getSyntacticDiagnostics(sf)) errors.push(`${path.relative(root,f)}: ${ts.flattenDiagnosticMessageText(d.messageText,' ')}`);
  const check = (node, spec) => {
    if (!spec.startsWith('.')) { externals.add(spec); return; }
    edges++;
    const resolved = ts.resolveModuleName(spec, f, opts, ts.sys).resolvedModule;
    if (!resolved) {
      if (fs.existsSync(path.resolve(path.dirname(f),spec)) && /\.(css|svg|png|jpg|json)$/.test(spec)) return;
      errors.push(`${path.relative(root,f)}: missing ${spec}`); return;
    }
    const target = program.getSourceFile(resolved.resolvedFileName);
    const symbol = target && checker.getSymbolAtLocation(target);
    const exported = new Set(symbol ? checker.getExportsOfModule(symbol).map(e=>e.name) : []);
    const names = [];
    if (ts.isImportDeclaration(node)) {
      if (node.importClause?.name) names.push('default');
      const nb = node.importClause?.namedBindings;
      if (nb && ts.isNamedImports(nb)) for(const e of nb.elements) names.push((e.propertyName || e.name).text);
    } else if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for(const e of node.exportClause.elements) names.push((e.propertyName || e.name).text);
    }
    for (const n of names) { bindings++; if(!exported.has(n)) errors.push(`${path.relative(root,f)}: ${spec} does not export ${n}`); }
  };
  const visit = node => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) check(node,node.moduleSpecifier.text);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length && ts.isStringLiteral(node.arguments[0])) check(node,node.arguments[0].text);
    ts.forEachChild(node,visit);
  }; visit(sf);
}
console.log(`${files.length} modules parsed; ${edges} relative module references checked; ${bindings} named/default bindings checked; ${externals.size} external specifiers not verified.`);
if(errors.length) {console.error(errors.join('\n'));process.exitCode=1;} else console.log('PASS: syntax and local import/export checks.');

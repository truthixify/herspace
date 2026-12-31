import { checkSprite, compareSprites } from '../src/qualification/check.ts';

const args = process.argv.slice(2);
const { code, report } =
  args.length === 1 && args[0] === 'compare'
    ? await compareSprites(process.env)
    : await checkSprite(args, process.env);
console.log(JSON.stringify(report, null, 2));
process.exitCode = code;

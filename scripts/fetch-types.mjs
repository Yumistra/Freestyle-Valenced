// npm installs @valenced/types from git but only keeps the files listed in its "files" field
// (the JSON import maps), not the .d.ts files. Fetch the full repo so tsc can see the types.
import { execFileSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'

const dir = 'node_modules/@valenced/types'
if (!existsSync(`${dir}/index.d.ts`)) {
	rmSync(dir, { recursive: true, force: true })
	execFileSync(
		'git',
		[
			'clone',
			'-q',
			'--depth',
			'1',
			'https://github.com/Valenced/valenced-types.git',
			dir,
		],
		{
			stdio: 'inherit',
		},
	)
	rmSync(`${dir}/.git`, { recursive: true, force: true })
}

import { readMhtml } from './mhtml';

const part = (headers: string[], body: string) =>
  [...headers, '', body].join('\r\n');

const mhtml = [
  'MIME-Version: 1.0',
  'Content-Type: multipart/related;',
  '\tboundary="B"',
  '',
  '',
  '--B',
  part(
    [
      'Content-Type: text/html',
      'Content-ID: <frame-1@x>',
      'Content-Transfer-Encoding: quoted-printable',
      'Content-Location: http://h/dir/page.html',
    ],
    [
      '<!-- <img src=3D"a.png"> --><img src=3D"a.png#top" srcset=3D"a.png 1x, /b.png=',
      ' 2x" alt=3D"a > b">',
      '<a href=3D"a.png">=C3=A9 =3D3D</a><link rel=3D"stylesheet" href=3D"cid:css-1@x">',
      '<div style=3D"content: \'=C3=A9\'; background: url(&quot;a.png&quot;)"></div>',
      '<svg><image xlink:href=3D"a.png"/><use xlink:href=3D"#i"/></svg>',
      '<style>p { background: url(//h/dir/a.png) } q { background: url(data:,x) }</style>',
      '<base href=3D"/other/"><img src=3D"c.png">',
    ].join('\r\n'),
  ),
  '--B',
  part(
    [
      'Content-Type: text/css',
      'Content-ID: <css-1@x>',
      'Content-Transfer-Encoding: 7bit',
      'Content-Location: http://h/dir/a.css',
    ],
    'a { background: url("http://h/dir/a.png") }',
  ),
  '--B',
  part(
    [
      'Content-Type: image/png',
      'Content-Transfer-Encoding: base64',
      'Content-Location: http://h/dir/a.png',
    ],
    Buffer.from('png').toString('base64'),
  ),
  '--B--',
  '',
].join('\r\n');

describe('readMhtml', () => {
  const names = [
    'http://h/dir/page.html',
    'http://h/dir/a.css',
    'http://h/dir/a.png',
  ];
  const assets = readMhtml(mhtml, (filename) => `n${names.indexOf(filename)}`);

  it('names the parts', () => {
    expect(assets.map((a) => a.filename)).toEqual(['n0', 'n1', 'n2']);
  });

  it('decodes the parts and points their links at each other', () => {
    expect(assets[0].content).toBe(
      [
        '<!-- <img src="a.png"> --><img src="n2#top" srcset="n2 1x, http://h/b.png 2x" alt="a > b">',
        '<a href="a.png">é =3D</a><link rel="stylesheet" href="n1">',
        '<div style="content: \'é\'; background: url(&quot;n2&quot;)"></div>',
        '<svg><image xlink:href="n2"/><use xlink:href="#i"/></svg>',
        "<style>p { background: url('n2') } q { background: url(data:,x) }</style>",
        '<base href=""><img src="http://h/other/c.png">',
        '',
      ].join('\r\n'),
    );
    expect(assets[1].content).toBe("a { background: url('n2') }\r\n");
    expect(assets[2].content).toBe('png');
  });

  it('refuses a document without a boundary', () => {
    expect(() => readMhtml('<html></html>', (n) => n)).toThrow('boundary');
  });
});

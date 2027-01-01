// Shared by the sender, student API and link renderer. Never expose preview,
// edit, pre-filled or account-specific query parameters to other students.
function publicLink(value:unknown) {
  if (typeof value!=='string'||value.length>600||!value.startsWith('https://')||
      /[\s\\#@]|%(?:0[0-9a-f]|1[0-9a-f]|7f|2f|5c)/i.test(value)) return null
  let url:URL
  try {url=new URL(value)} catch {return null}
  if (url.username||url.password||url.port) return null
  return url
}

export function safeNotionUrl(value:unknown):string|null {
  const url=publicLink(value)
  if (!url||!/^([a-z0-9-]+\.notion\.site|(?:www\.)?notion\.so)$/.test(url.hostname)||
      !/^\/(?:[a-zA-Z0-9%_-]+\/)?(?:[a-zA-Z0-9%_-]+-)?[a-f0-9]{32}\/?$/i.test(url.pathname)||
      (url.search&&!/^\?source=copy_link$/.test(url.search))) return null
  return url.origin+url.pathname
}

export function safeCardUrl(value:unknown):string|null {
  const url=publicLink(value)
  if (!url) return null
  if (url.hostname==='forms.gle'&&/^\/[a-zA-Z0-9_-]{8,}$/.test(url.pathname)&&!url.search)
    return url.href
  if (url.hostname!=='docs.google.com'||!/^\/forms\/d\/(?:e\/)?[a-zA-Z0-9_-]{15,}\/viewform$/.test(url.pathname))
    return null
  for (const [key,val] of url.searchParams)
    if (!(key==='usp'&&['send_form','sf_link','sharing','header'].includes(val))&&
        !(['pli','authuser'].includes(key)&&/^\d+$/.test(val))) return null
  return url.origin+url.pathname
}

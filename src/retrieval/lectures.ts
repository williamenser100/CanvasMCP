// Match the lecture number itself, rather than a number in its date, or a
// prefix of another lecture number. Swedish Canvas titles and PDF filenames
// often use Föreläsning, F10, or EL1000_F10_... rather than English keywords.
export function matchesLecture(title: string, number: number): boolean {
  return new RegExp(`(?:lecture|föreläsning|forelasning)\\s*0*${number}(?!\\d)`, 'iu').test(title)
    || new RegExp(`(?:^|[\\s_-])[FL]0*${number}(?=$|[\\s_.:-])`, 'iu').test(title);
}

export function researchReportBody(content) {
  if (typeof content === 'string') return { markdown: content };
  if (content?.media_type !== 'text/markdown') return undefined;

  const { markdown, artifact } = content;
  const hasMarkdown = typeof markdown === 'string';
  const hasArtifact = typeof artifact?.media_type === 'string' && typeof artifact.url === 'string';
  return hasMarkdown !== hasArtifact ? content : undefined;
}

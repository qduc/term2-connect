// Send the gathered candidates without waiting for a dead interface. Leave a
// short window for a second address family or server after a usable result.
// A stalled discovery attempt still has an overall deadline.
export async function describe(peer, description, path) {
  let deadline, settle;
  const gathered = new Promise((resolve) => {
    peer.onicecandidate = ({ candidate }) => {
      if (!candidate) return resolve();
      const wanted = path === 'turn' ? 'relay' : 'srflx';
      if (!settle && (candidate.type === wanted || candidate.candidate?.includes(' typ ' + wanted)))
        settle = setTimeout(resolve, 300);
    };
    deadline = setTimeout(resolve, 3000);
  });
  try {
    await peer.setLocalDescription(description);
    await gathered;
    return peer.localDescription.sdp;
  } finally {
    clearTimeout(deadline);
    clearTimeout(settle);
    peer.onicecandidate = null;
  }
}

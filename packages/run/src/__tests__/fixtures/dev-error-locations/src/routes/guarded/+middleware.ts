interface User {
  id: number;
  name: string;
}

type Session = { user?: User };

const middleware: Run.Handler = (_, next) => {
  const session: Session = {};
  return session.user!.name ? next() : new Response();
};

export default middleware;

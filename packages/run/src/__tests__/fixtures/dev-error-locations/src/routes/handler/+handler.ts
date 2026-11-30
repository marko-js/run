interface Item {
  id: number;
  title: string;
}

type Items = Item[];

export const GET = Run.GET(() => {
  const items: Items = [];
  return new Response(items[0].title);
});

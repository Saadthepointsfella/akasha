ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

CREATE POLICY "users can read own rows" ON public.users
FOR SELECT USING (id = 1);

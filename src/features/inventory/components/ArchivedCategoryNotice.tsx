import type { Product } from '../../../lib/api'

export default function ArchivedCategoryNotice({ product }: { product: Product | null }) {
  if (product?.category?.isActive !== false) return null
  return (
    <p className="alert-warning">
      {product.category.name} is archived. You can still add stock and check it in Products.
      Inventory hides products in archived categories.
    </p>
  )
}

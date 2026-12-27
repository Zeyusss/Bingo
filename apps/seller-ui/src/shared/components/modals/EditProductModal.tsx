import { X, Save, Package, DollarSign, FileText, AlertCircle, ChevronDown, ArrowUp, ArrowDown, ImagePlus } from 'lucide-react';
import React, { useState, useEffect } from 'react';
import { Button, Input } from "packages/ui";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import { convertToWebP } from "packages/utils/convertToWebP";
import toast from "react-hot-toast";
import { LAYER } from "@packages/utils/layers";

type EditImage = { fileId: string; url: string };
const MAX_IMAGES = 8;


interface EditProductModalProps {
  product: any;
  isOpen: boolean;
  onClose: () => void;
  // formData is null when only the images changed, images is null when they did not
  onSave: (change: { formData: any | null; images: { fileId: string; file_url: string }[] | null }) => void;
  isSaving: boolean;
  // True when the last save was refused. The dialog stays open on a failure, so the sentence
  // belongs here, where the seller can still see the form it is about - not in a toast that
  // has expired by the time they close it and find the row unchanged.
  saveFailed?: boolean;
}

const EditProductModal: React.FC<EditProductModalProps> = ({
  product,
  isOpen,
  onClose,
  onSave,
  isSaving,
  saveFailed = false,
}) => {
  const [editFormData, setEditFormData] = useState({
    title: '',
    detailed_description: '',
    regular_price: '',
    sale_price: '',
    category: '',
    subCategory: '',
    stock: '',
    tags: '',
    starting_date: '',
    ending_date: ''
  });

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [hasChanges, setHasChanges] = useState(false);
  const [originalData, setOriginalData] = useState<any>(null);
  const [categories, setCategories] = useState<string[]>([]);
  const [images, setImages] = useState<EditImage[]>([]);
  const [originalImages, setOriginalImages] = useState<EditImage[]>([]);
  const [uploading, setUploading] = useState(false);
  const imagesChanged =
    images.length !== originalImages.length ||
    images.some((image, i) => image.fileId !== originalImages[i]?.fileId);

  useEffect(() => {
    const fetchCategories = async () => {
      try {
        const response = await fetch(`${process.env.NEXT_PUBLIC_SERVER_URL}/product/api/get-seller-categories`, {
          credentials: 'include'
        });
        if (!response.ok) {
          throw new Error(`HTTP error! status: ${response.status}`);
        }
        const data = await response.json();
        setCategories(data.categories || []);
      } catch (error) {
        console.error('Failed to fetch categories:', error);
        setCategories([]);
      }
    };
    
    if (isOpen) {
      fetchCategories();
    }
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && product) {
      const original = {
        title: product.title || '',
        detailed_description: product.detailed_description || product.short_description || '',
        regular_price: product.regular_price ? product.regular_price.toString() : '',
        sale_price: product.sale_price ? product.sale_price.toString() : '',
        category: product.category || '',
        subCategory: product.subCategory || product.subcategory || '', 
        stock: product.stock ? product.stock.toString() : '0',
        tags: Array.isArray(product.tags) ? product.tags.join(', ') : (typeof product.tags === 'string' ? product.tags : ''),
        starting_date: product.starting_date ? new Date(product.starting_date).toISOString().split('T')[0] : '',
        ending_date: product.ending_date ? new Date(product.ending_date).toISOString().split('T')[0] : ''
      };
      
      const current: EditImage[] = (Array.isArray(product.images) ? product.images : [])
        .filter((image: any) => image?.file_id && image?.url)
        .map((image: any) => ({ fileId: image.file_id, url: image.url }));
      setImages(current);
      setOriginalImages(current);
      setOriginalData(original);
      setEditFormData(original);
      setHasChanges(false);
      setErrors({});
    }
  }, [isOpen, product]);

  useEffect(() => {
    if (originalData) {
      const changed = Object.keys(editFormData).some(
        key => editFormData[key as keyof typeof editFormData] !== originalData[key]
      );
      setHasChanges(changed || imagesChanged);
    }
  }, [editFormData, originalData, imagesChanged]);

  const validateForm = () => {
    const newErrors: Record<string, string> = {};
    
    if (!editFormData.title.trim()) {
      newErrors.title = 'Product title is required';
    }
    
    if (editFormData.regular_price && parseFloat(editFormData.regular_price) <= 0) {
      newErrors.regular_price = 'Regular price must be greater than 0';
    }
    
    if (editFormData.sale_price && parseFloat(editFormData.sale_price) <= 0) {
      newErrors.sale_price = 'Sale price must be above 0';
    }
    
    if (editFormData.stock && parseInt(editFormData.stock) < 0) {
      newErrors.stock = 'Stock cannot be negative';
    }
    
    if ((product?.starting_date || product?.ending_date)) {
      if (editFormData.starting_date && editFormData.ending_date) {
        const startDate = new Date(editFormData.starting_date);
        const endDate = new Date(editFormData.ending_date);
        
        if (startDate >= endDate) {
          newErrors.ending_date = 'End date must be after start date';
        }
      }
    }
    
    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const formChanged = originalData
    ? Object.keys(editFormData).some(
        key => editFormData[key as keyof typeof editFormData] !== originalData[key]
      )
    : false;

  // Whether the product being edited is on sale now. The hint beside the field says
  // what clearing it would do, and that is only "end the sale" when there is a sale
  // to end: on a product with no discount the field is empty already and the price it
  // would name is the one in force, so the hint states the field's rule instead
  // (row 928).
  const hasStoredSale =
    product?.sale_price != null &&
    product?.regular_price != null &&
    Number(product.sale_price) < Number(product.regular_price);

  const handleSave = () => {
    if (!validateForm()) return;
    if (imagesChanged && images.length === 0) {
      setErrors((prev) => ({ ...prev, images: 'A product needs at least one image' }));
      return;
    }
    onSave({
      formData: formChanged ? editFormData : null,
      images: imagesChanged ? images.map((image) => ({ fileId: image.fileId, file_url: image.url })) : null,
    });
  };

  const moveImage = (index: number, by: number) => {
    const target = index + by;
    if (target < 0 || target >= images.length) return;
    setImages((prev) => {
      const next = [...prev];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  };

  const removeImage = (index: number) => {
    setImages((prev) => prev.filter((_, i) => i !== index));
  };

  const addImage = async (file: File | undefined) => {
    if (!file || images.length >= MAX_IMAGES) return;
    setUploading(true);
    try {
      const fileName = await convertToWebP(file);
      const response = await axiosInstance.post('/product/api/upload-product-image', { fileName });
      setImages((prev) => [...prev, { fileId: response.data.fileId, url: response.data.file_url }]);
      setErrors((prev) => ({ ...prev, images: '' }));
    } catch (error) {
      console.error(error);
      toast.error('Image upload failed. Please try again.');
    } finally {
      setUploading(false);
    }
  };

  const handleClose = () => {
    if (hasChanges) {
      if (window.confirm('You have unsaved changes. Are you sure you want to close?')) {
        onClose();
      }
    } else {
      onClose();
    }
  };

  if (!isOpen) return null;

  return (
    <div className='fixed top-0 left-0 w-full h-full bg-black bg-opacity-50 flex items-center justify-center' style={{ zIndex: LAYER.modal }}>
      <div className='bg-white rounded-xl max-w-4xl w-full mx-4 shadow-2xl overflow-hidden max-h-[95vh] flex flex-col'>
        {/* Header */}
        <div className='flex justify-between items-center px-6 py-4 border-b border-gray-200 bg-white'>
          <div className='flex items-center space-x-3'>
            <div className='p-2 rounded-full bg-blue-100'>
              <Package className='h-5 w-5 text-blue-600' />
            </div>
            <div>
              <h3 className='text-lg font-semibold text-gray-900'>Edit Product</h3>
              <p className='text-sm text-gray-500'>Update product information and settings</p>
            </div>
          </div>
          <div className='flex items-center space-x-2'>
            {hasChanges && (
              <span className='text-xs bg-orange-100 text-orange-600 px-2 py-1 rounded-full font-medium'>
                Unsaved changes
              </span>
            )}
            <button 
              onClick={handleClose} 
              className='text-gray-400 hover:text-gray-600 hover:bg-gray-200 p-2 rounded-full transition-colors'
            >
              <X size={20} />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-6 overflow-y-auto max-h-[calc(95vh-140px)]">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Left Column - Basic Information */}
            <div className="space-y-6">
              <div className="bg-gray-50 p-4 rounded-lg">
                <h4 className="font-semibold text-gray-900 mb-4 flex items-center">
                  <FileText className="h-5 w-5 mr-2" />Basic Information
                </h4>
                <div className="space-y-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      Product Title *
                    </label>
                    <Input
                      type="text"
                      value={editFormData.title}
                      onChange={(e) =>
                        setEditFormData((prev: any) => ({ ...prev, title: e.target.value }))
                      }
                      placeholder="Enter product title"
                      className={errors.title ? 'border-red-300 focus:border-red-500' : ''}
                    />
                    {errors.title && (
                      <p className="text-red-500 text-xs mt-1 flex items-center">
                        <AlertCircle className="h-3 w-3 mr-1" />{errors.title}
                      </p>
                    )}
                  </div>
                  
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      Category *
                    </label>
                    <div className="relative">
                      <select
                        value={editFormData.category}
                        onChange={(e) =>
                          setEditFormData((prev: any) => ({ ...prev, category: e.target.value, subCategory: '' }))
                        }
                        className={`w-full px-3 py-2 border rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-colors appearance-none bg-white ${
                          errors.category ? 'border-red-300 focus:border-red-500 focus:ring-red-200' : 'border-gray-300'
                        }`}
                      >
                        <option value="">Select a category</option>
                        {Array.isArray(categories) && categories.map((category) => (
                          <option key={category} value={category}>
                            {category}
                          </option>
                        ))}
                      </select>
                      <ChevronDown className="absolute right-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-gray-400 pointer-events-none" />
                    </div>
                    {errors.category && (
                      <p className="text-red-500 text-xs mt-1 flex items-center">
                        <AlertCircle className="h-3 w-3 mr-1" />{errors.category}
                      </p>
                    )}
                  </div>
                  
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      Description
                    </label>
                    <textarea
                      value={editFormData.detailed_description}
                      onChange={(e) =>
                        setEditFormData((prev: any) => ({ ...prev, detailed_description: e.target.value }))
                      }
                      placeholder="Enter product description"
                      rows={4}
                      className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-colors resize-vertical"
                    />
                  </div>
                </div>
              </div>

              <div className="bg-gray-50 p-4 rounded-lg" data-testid="edit-images">
                <h4 className="font-semibold text-gray-900 mb-1 flex items-center">
                  <ImagePlus className="h-5 w-5 mr-2" />Images
                </h4>
                <p className="text-xs text-gray-500 mb-3">The first image is the main one. Up to {MAX_IMAGES}.</p>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  {images.map((image, index) => (
                    <div key={image.fileId} className="border border-gray-200 rounded-md bg-white p-1">
                      <img src={image.url} alt={`Product image ${index + 1}`} className="w-full h-24 object-cover rounded" />
                      <div className="flex items-center justify-between mt-1 text-xs text-gray-600">
                        <span>{index === 0 ? 'Main' : index + 1}</span>
                        <span className="flex items-center gap-1">
                          <button type="button" aria-label="Move earlier" disabled={index === 0} onClick={() => moveImage(index, -1)} className="p-1 disabled:opacity-30"><ArrowUp className="h-4 w-4" /></button>
                          <button type="button" aria-label="Move later" disabled={index === images.length - 1} onClick={() => moveImage(index, 1)} className="p-1 disabled:opacity-30"><ArrowDown className="h-4 w-4" /></button>
                          <button type="button" aria-label="Remove image" onClick={() => removeImage(index)} className="p-1 text-red-600"><X className="h-4 w-4" /></button>
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
                {images.length < MAX_IMAGES && (
                  <label className="mt-3 inline-flex items-center gap-2 text-sm text-blue-600 cursor-pointer">
                    <ImagePlus className="h-4 w-4" />
                    {uploading ? 'Uploading...' : 'Add image'}
                    <input type="file" accept="image/*" className="hidden" disabled={uploading}
                      onChange={(e) => { addImage(e.target.files?.[0]); e.target.value = ''; }} />
                  </label>
                )}
                {errors.images && (
                  <p className="text-red-500 text-xs mt-1 flex items-center">
                    <AlertCircle className="h-3 w-3 mr-1" />{errors.images}
                  </p>
                )}
              </div>
            </div>

            {/* Right Column - Pricing & Inventory */}
            <div className="space-y-6">
              <div className="bg-gray-50 p-4 rounded-lg">
                <h4 className="font-semibold text-gray-900 mb-4 flex items-center">
                  <DollarSign className="h-5 w-5 mr-2" />Pricing & Inventory
                </h4>
                <div className="space-y-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      Regular Price *
                    </label>
                    <Input
                      type="number"
                      step="0.01"
                      value={editFormData.regular_price}
                      onChange={(e) =>
                        setEditFormData((prev: any) => ({ ...prev, regular_price: e.target.value }))
                      }
                      placeholder="0.00"
                      className={errors.regular_price ? 'border-red-300 focus:border-red-500' : ''}
                    />
                    {errors.regular_price && (
                      <p className="text-red-500 text-xs mt-1 flex items-center">
                        <AlertCircle className="h-3 w-3 mr-1" />{errors.regular_price}
                      </p>
                    )}
                  </div>
                  
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      Sale Price
                    </label>
                    <Input
                      type="number"
                      step="0.01"
                      value={editFormData.sale_price}
                      onChange={(e) =>
                        setEditFormData((prev: any) => ({ ...prev, sale_price: e.target.value }))
                      }
                      placeholder="No sale price"
                      className={errors.sale_price ? 'border-red-300 focus:border-red-500' : ''}
                    />
                    {errors.sale_price && (
                      <p className="text-red-500 text-xs mt-1 flex items-center">
                        <AlertCircle className="h-3 w-3 mr-1" />{errors.sale_price}
                      </p>
                    )}
                    {/* Both states open the same way and each names what the empty
                        box means there. The rule itself ("above 0") is the error's
                        sentence, not the hint's: with no sale the field is optional
                        and empty, and a hint that only states the rule both hides
                        that empty is valid and repeats the red line 4px above it
                        (row 928, render review). */}
                    <p className="text-xs text-gray-500 mt-1">
                      {hasStoredSale
                        ? 'Leave it empty to end the sale: the product goes back to its regular price'
                        : 'Leave it empty for no sale'}
                    </p>
                  </div>
                  
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      Stock Quantity *
                    </label>
                    <Input
                      type="number"
                      value={editFormData.stock}
                      onChange={(e) =>
                        setEditFormData((prev: any) => ({ ...prev, stock: e.target.value }))
                      }
                      placeholder="0"
                      className={errors.stock ? 'border-red-300 focus:border-red-500' : ''}
                    />
                    {errors.stock && (
                      <p className="text-red-500 text-xs mt-1 flex items-center">
                        <AlertCircle className="h-3 w-3 mr-1" />{errors.stock}
                      </p>
                    )}
                    <p className="text-xs text-gray-500 mt-1">
                      Units held by open checkouts are not shown here. Your change is applied on top of the current available stock, so a sale that lands while you edit is not overwritten.
                    </p>
                  </div>
                  
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-2">
                      Tags
                    </label>
                    <Input
                      type="text"
                      value={editFormData.tags}
                      onChange={(e) =>
                        setEditFormData((prev: any) => ({ ...prev, tags: e.target.value }))
                      }
                      placeholder="tag1, tag2, tag3"
                    />
                    <p className="text-xs text-gray-500 mt-1">Separate tags with commas</p>
                  </div>
                </div>
              </div>
              
              {/* Event Dates Section - Only show if product has event dates */}
              {(product?.starting_date || product?.ending_date) && (
                <div className="bg-blue-50 p-4 rounded-lg">
                  <h4 className="font-semibold text-gray-900 mb-4 flex items-center">
                    <Package className="h-5 w-5 mr-2" />Event Dates
                  </h4>
                  <div className="space-y-4">
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-2">
                        Event Start Date
                      </label>
                      <Input
                        type="date"
                        value={editFormData.starting_date}
                        onChange={(e) =>
                          setEditFormData((prev: any) => ({ ...prev, starting_date: e.target.value }))
                        }
                        className={errors.starting_date ? 'border-red-300 focus:border-red-500' : ''}
                      />
                      {errors.starting_date && (
                        <p className="text-red-500 text-xs mt-1 flex items-center">
                          <AlertCircle className="h-3 w-3 mr-1" />{errors.starting_date}
                        </p>
                      )}
                    </div>
                    
                    <div>
                      <label className="block text-sm font-medium text-gray-700 mb-2">
                        Event End Date
                      </label>
                      <Input
                        type="date"
                        value={editFormData.ending_date}
                        onChange={(e) =>
                          setEditFormData((prev: any) => ({ ...prev, ending_date: e.target.value }))
                        }
                        className={errors.ending_date ? 'border-red-300 focus:border-red-500' : ''}
                      />
                      {errors.ending_date && (
                        <p className="text-red-500 text-xs mt-1 flex items-center">
                          <AlertCircle className="h-3 w-3 mr-1" />{errors.ending_date}
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Footer Actions */}
        <div className="flex justify-end space-x-3 px-6 py-4 bg-gray-50 border-t border-gray-200">
          {saveFailed && (
            // In place, in the object it is about, and no second toast: the interceptor has
            // already said why the request failed, and this says what that means for the form.
            //
            // "May not have been", not "were not": a 4xx is a refusal the server did confirm,
            // so the firmer sentence is merely overstated there - but a 5xx or a lost
            // connection leaves the outcome unknown, and "were not saved" would be false on
            // exactly the failure where the seller most needs to check. The weaker claim is
            // true of both, and it is the same claim the toast makes when it says nothing was
            // confirmed.
            <p role="alert" className="mr-auto self-center text-sm font-medium text-red-600">
              Your changes may not have been saved.
            </p>
          )}
          <Button
            variant="outline"
            onClick={handleClose}
            disabled={isSaving}
            className="px-6"
          >
            Cancel
          </Button>
          <Button
            onClick={handleSave}
            disabled={!hasChanges || isSaving || uploading}
            className="px-6 flex items-center space-x-2 bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Save className="h-4 w-4" />
            <span>
              {isSaving ? "Saving..." : "Save Changes"}
            </span>
          </Button>
        </div>
      </div>
    </div>
  );
}

export default EditProductModal;
